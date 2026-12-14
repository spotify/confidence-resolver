package flag_logger

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	resolverv1 "github.com/spotify/confidence-resolver/openfeature-provider/go/confidence/internal/proto/resolverinternal"
	"google.golang.org/protobuf/proto"
)

const cloudflareIngestURL = "https://epx-flags-logs.experimentation-platform.workers.dev/v1/flagLogs:ingest"

const (
	httpMaxAttempts = 3
	httpBaseBackoff = 200 * time.Millisecond
)

// httpSender sends flag logs via HTTP POST to the Cloudflare ingestor.
// It wraps the WriteFlagLogsRequest in an IngestFlagLogsRequest with the
// account ID before sending.
type httpSender struct {
	httpClient   *http.Client
	clientSecret string
	accountID    func() string
}

func newHttpSender(clientSecret string, accountID func() string, httpClient *http.Client) *httpSender {
	if httpClient == nil {
		httpClient = &http.Client{Timeout: 30 * time.Second}
	}
	return &httpSender{
		httpClient:   httpClient,
		clientSecret: clientSecret,
		accountID:    accountID,
	}
}

// send retries the ingestor on transient failures (network errors, 429, 5xx), mirroring the
// gRPC edge path's retry budget, so both destinations get the same treatment.
func (h *httpSender) send(ctx context.Context, request *resolverv1.WriteFlagLogsRequest) error {
	ingestReq := &resolverv1.IngestFlagLogsRequest{
		AccountId: h.accountID(),
		Batch:     request,
	}

	body, err := proto.Marshal(ingestReq)
	if err != nil {
		return fmt.Errorf("failed to marshal IngestFlagLogsRequest: %w", err)
	}

	var lastErr error
	for attempt := 0; attempt < httpMaxAttempts; attempt++ {
		if attempt > 0 {
			if err := sleepContext(ctx, httpBaseBackoff<<(attempt-1)); err != nil {
				return err
			}
		}
		if err := h.post(ctx, body); err == nil {
			return nil
		} else if lastErr = err; !isRetryableHTTPErr(err) {
			return err
		}
	}
	return lastErr
}

// sleepContext waits for d, or returns early with the context's error.
func sleepContext(ctx context.Context, d time.Duration) error {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// statusError marks a non-2xx answer; its code decides retryability.
type statusError struct {
	code int
}

func (e *statusError) Error() string {
	return fmt.Sprintf("unexpected HTTP status: %d", e.code)
}

// isRetryableHTTPErr retries network problems and 429/5xx answers; other statuses are rejections.
func isRetryableHTTPErr(err error) bool {
	var se *statusError
	if errors.As(err, &se) {
		return se.code == http.StatusTooManyRequests || se.code >= http.StatusInternalServerError
	}
	return true
}

func (h *httpSender) post(ctx context.Context, body []byte) error {
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, cloudflareIngestURL, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("failed to create HTTP request: %w", err)
	}
	httpReq.Header.Set("Content-Type", "application/protobuf")
	httpReq.Header.Set("Authorization", fmt.Sprintf("ClientSecret %s", h.clientSecret))

	resp, err := h.httpClient.Do(httpReq)
	if err != nil {
		return fmt.Errorf("HTTP request failed: %w", err)
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, resp.Body) //nolint:errcheck

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return &statusError{code: resp.StatusCode}
	}
	return nil
}
