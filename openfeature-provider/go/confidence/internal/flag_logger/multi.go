package flag_logger

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	admin "github.com/spotify/confidence-resolver/openfeature-provider/go/confidence/internal/proto/admin"
	resolverv1 "github.com/spotify/confidence-resolver/openfeature-provider/go/confidence/internal/proto/resolverinternal"
	"google.golang.org/grpc/metadata"
)

// logSender is a synchronous function that sends flag logs to a single destination.
type logSender func(ctx context.Context, request *resolverv1.WriteFlagLogsRequest) error

// destinationTimeout bounds one destination's delivery attempts.
const destinationTimeout = 30 * time.Second

// MultiDestinationFlagLogger routes flag logs with a fixed delivery policy: Spotify Edge
// first (primary), the Cloudflare ingestor as fallback on error. The order does not depend
// on the CDN state's log_destinations.
type MultiDestinationFlagLogger struct {
	senders  map[admin.LogDestination]logSender
	logger   *slog.Logger
	wg       sync.WaitGroup
	attempts atomic.Int64
	failures atomic.Int64
	TelemetryCounters
}

// NewMultiDestinationFlagLogger creates a flag logger that routes to multiple
// destinations based on the CDN state.
//
// grpcStub is the existing gRPC client for the Spotify Edge path.
// httpClient is used for the Cloudflare HTTP path (nil uses default).
// clientSecret is used for authorization on both paths.
// accountID returns the current account ID (needed for the Cloudflare path).
func NewMultiDestinationFlagLogger(
	grpcStub resolverv1.InternalFlagLoggerServiceClient,
	clientSecret string,
	httpClient *http.Client,
	accountID func() string,
	logger *slog.Logger,
) *MultiDestinationFlagLogger {
	httpS := newHttpSender(clientSecret, accountID, httpClient)

	senders := map[admin.LogDestination]logSender{
		admin.LogDestination_LOG_DESTINATION_SPOTIFY_EDGE: makeGrpcSender(grpcStub, clientSecret),
		admin.LogDestination_LOG_DESTINATION_CLOUDFLARE:   httpS.send,
	}

	return &MultiDestinationFlagLogger{
		senders: senders,
		logger:  logger,
	}
}

// makeGrpcSender returns a logSender that sends via gRPC.
func makeGrpcSender(stub resolverv1.InternalFlagLoggerServiceClient, clientSecret string) logSender {
	return func(ctx context.Context, request *resolverv1.WriteFlagLogsRequest) error {
		md := metadata.Pairs("authorization", fmt.Sprintf("ClientSecret %s", clientSecret))
		rpcCtx := metadata.NewOutgoingContext(ctx, md)
		_, err := stub.ClientWriteFlagLogs(rpcCtx, request)
		return err
	}
}

// Write sends flag logs asynchronously, routing to the configured destinations.
func (m *MultiDestinationFlagLogger) Write(request *resolverv1.WriteFlagLogsRequest) {
	flagAssignedCount := len(request.FlagAssigned)
	clientResolveCount := len(request.ClientResolveInfo)
	flagResolveCount := len(request.FlagResolveInfo)

	if clientResolveCount == 0 && flagAssignedCount == 0 && flagResolveCount == 0 && request.TelemetryData == nil {
		m.logger.Debug("Skipping empty flag log request")
		return
	}

	m.logger.Debug("Sending flag logs",
		"flag_assigned", flagAssignedCount,
		"client_resolve_info", clientResolveCount,
		"flag_resolve_info", flagResolveCount)

	m.DrainAndStamp(request)

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()

		dests := m.resolveDestinations()
		var lastErr error

		for i, dest := range dests {
			sender, ok := m.senders[dest]
			if !ok {
				m.logger.Warn("Unknown log destination, skipping", "destination", dest)
				continue
			}

			// Each destination gets its own budget: a primary that runs out its
			// clock must not hand the fallback an already-expired context.
			ctx, cancel := context.WithTimeout(context.Background(), destinationTimeout)
			err := sender(ctx, request)
			cancel()
			if err != nil {
				label := "primary"
				if i > 0 {
					label = "fallback"
				}
				m.logger.Warn("Flag log send failed", "destination", dest, "role", label, "error", err)
				lastErr = err
				continue // try next destination
			}

			// Success
			m.logger.Debug("Successfully sent flag log",
				"destination", dest,
				"flag_assigned", len(request.FlagAssigned),
				"client_resolve_info", len(request.ClientResolveInfo),
				"flag_resolve_info", len(request.FlagResolveInfo))
			lastErr = nil
			break
		}

		if lastErr != nil {
			m.failures.Add(1)
			m.RestoreOnFailure(request)
		} else {
			m.FlushSucceeded.Add(1)
		}

		if m.attempts.Add(1)%10 == 0 {
			if failures := m.failures.Swap(0); failures > 0 {
				m.logger.Warn("Flag log write failures", "failures", failures, "window", 10)
			}
		}
	}()
}

// resolveDestinations returns the ordered destinations to try. The policy is fixed: Spotify
// Edge first, then the Cloudflare ingestor as fallback, regardless of the CDN state.
func (m *MultiDestinationFlagLogger) resolveDestinations() []admin.LogDestination {
	return []admin.LogDestination{
		admin.LogDestination_LOG_DESTINATION_SPOTIFY_EDGE,
		admin.LogDestination_LOG_DESTINATION_CLOUDFLARE,
	}
}

// Shutdown waits for all pending async writes to complete.
func (m *MultiDestinationFlagLogger) Shutdown() {
	m.wg.Wait()
}
