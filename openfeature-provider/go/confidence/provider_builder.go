package confidence

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"time"

	et "github.com/spotify/confidence-resolver/openfeature-provider/go/confidence/internal/event_tracking"
	fl "github.com/spotify/confidence-resolver/openfeature-provider/go/confidence/internal/flag_logger"
	lr "github.com/spotify/confidence-resolver/openfeature-provider/go/confidence/internal/local_resolver"
	resolverv1 "github.com/spotify/confidence-resolver/openfeature-provider/go/confidence/internal/proto/resolverinternal"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials"
)

const confidenceDomain = "edge-grpc.spotify.com"

type ProviderConfig struct {
	ClientSecret                  string
	EncryptionKey                 string // Required: hex-encoded AES-256 key for decrypting CDN state
	Logger                        *slog.Logger
	TransportHooks                TransportHooks       // Optional: defaults to DefaultTransportHooks
	MaterializationStore          MaterializationStore // Optional
	UseRemoteMaterializationStore bool                 // set to true to use a Remote lookup for materializations. Requires that MaterializationStore is nil.
	StatePollInterval             time.Duration        // Optional: interval for state polling, defaults to 10 seconds
	LogPollInterval               time.Duration        // Optional: interval for log flushing, defaults to 60 seconds
	InitializationTimeout         time.Duration        // Optional: total startup retry budget, defaults to 30 seconds
	ResolverPoolSize              int                  // Optional: number of WASM resolver instances in the pool, defaults to 2
	UseWasmInterpreter            bool                 // Optional: wazero interpreter instead of JIT — see provider README; default false
	// EnableApplyDedup is retained for compatibility and is now redundant:
	// apply-event dedup is on by default. Because this is a plain bool, leaving
	// it false is indistinguishable from not setting it, so false does NOT turn
	// dedup off — use DisableApplyDedup for that.
	EnableApplyDedup bool
	// DisableApplyDedup turns off apply-event deduplication, so every apply is
	// logged even when an identical assignment was just logged. Dedup is on by
	// default; set this only if you need the unfiltered apply stream. Takes
	// precedence over EnableApplyDedup.
	DisableApplyDedup bool
	// DisableExposureCollection disables exposure/assignment collection for all
	// OpenFeature evaluations through this provider. Use only for exceptional
	// no-exposure modes; resolve logs and telemetry are still sent.
	DisableExposureCollection bool
	// DropStateBeforeValidation opts the WASM resolver into the
	// memory-optimized state swap: the previous resolver state is freed
	// before the new one is validated. By default the previous state is kept
	// until the new one has passed validation, so a failed state update never
	// leaves the resolver stateless; set this only when the swap's peak
	// memory matters more than surviving a failed update.
	//
	// Experimental: this field, and the keep-previous-state default it opts
	// out of, are experimental and may change or be removed in a future
	// release.
	DropStateBeforeValidation bool
}

type ProviderTestConfig struct {
	StateProvider         StateProvider
	FlagLogger            FlagLogger
	ClientSecret          string
	Logger                *slog.Logger
	MaterializationStore  MaterializationStore // Optional
	StatePollInterval     time.Duration        // Optional: interval for state polling, defaults to 10 seconds
	LogPollInterval       time.Duration        // Optional: interval for log flushing, defaults to 60 seconds
	InitializationTimeout time.Duration        // Optional: total startup retry budget, defaults to 30 seconds
	ResolverPoolSize      int                  // Optional: number of WASM resolver instances in the pool, defaults to 2
	UseWasmInterpreter    bool                 // Optional: wazero interpreter instead of JIT — see provider README; default false
	// DisableApplyDedup turns off apply-event deduplication. Dedup is on by
	// default here too, so a test provider behaves like a real one; set this
	// when a test needs to observe every apply rather than the deduped stream.
	DisableApplyDedup bool
	// DisableExposureCollection disables exposure/assignment collection for all
	// OpenFeature evaluations through this provider. Use only for exceptional
	// no-exposure modes; resolve logs and telemetry are still sent.
	DisableExposureCollection bool
	// DropStateBeforeValidation opts the WASM resolver into the
	// memory-optimized state swap (see WithDropStateBeforeValidation).
	// Experimental: may change or be removed.
	DropStateBeforeValidation bool
}

func NewProvider(ctx context.Context, config ProviderConfig) (*LocalResolverProvider, error) {
	if err := validateEncryptionKey(config.EncryptionKey); err != nil {
		return nil, err
	}
	if config.ClientSecret == "" {
		return nil, fmt.Errorf("ClientSecret is required")
	}

	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{
			Level: slog.LevelInfo,
		}))
	}

	// Create gRPC connection for flag logger
	hooks := config.TransportHooks
	if hooks == nil {
		hooks = DefaultTransportHooks
	}

	tlsCreds := credentials.NewTLS(nil)
	baseOpts := []grpc.DialOption{
		grpc.WithTransportCredentials(tlsCreds),
		// Retry transient Edge failures (UNAVAILABLE) in the gRPC stack, so a blip
		// does not push the batch to the Cloudflare fallback.
		grpc.WithDefaultServiceConfig(RetryServiceConfig),
	}

	target, opts := hooks.ModifyGRPCDial(confidenceDomain, baseOpts)
	conn, err := grpc.NewClient(target, opts...)
	if err != nil {
		return nil, fmt.Errorf("failed to create connection: %w", err)
	}

	// Create state provider and flag logger
	flagLoggerService := resolverv1.NewInternalFlagLoggerServiceClient(conn)
	// Build HTTP transport using hooks and pass into state fetcher
	transport := hooks.WrapHTTP(http.DefaultTransport)
	stateProvider, err := NewFlagsAdminStateFetcherWithEncryption(config.ClientSecret, config.EncryptionKey, logger, transport)
	if err != nil {
		return nil, err
	}
	flagLogger := fl.NewMultiDestinationFlagLogger(
		flagLoggerService,
		config.ClientSecret,
		&http.Client{Transport: transport, Timeout: 30 * time.Second},
		stateProvider.GetAccountID,
		logger,
	)
	materializationStore := config.MaterializationStore
	if materializationStore == nil {
		materializationStore = newUnsupportedMaterializationStore()
	}
	if config.UseRemoteMaterializationStore {
		materializationStore = newRemoteMaterializationStore(resolverv1.NewInternalFlagLoggerServiceClient(conn), config.ClientSecret)
	}

	initLabels := map[string]string{
		"encryption": strconv.FormatBool(config.EncryptionKey != ""),
	}
	resolverSupplier := newLocalResolverSupplier(config.ResolverPoolSize, config.UseWasmInterpreter, initLabels)
	resolverSupplierWithMaterialization := wrapResolverSupplierWithMaterializations(resolverSupplier, materializationStore)
	providerOpts := buildProviderOptions(config.StatePollInterval, config.LogPollInterval, config.InitializationTimeout, config.DisableApplyDedup, config.DisableExposureCollection, config.DropStateBeforeValidation)
	providerOpts = append(providerOpts,
		WithEventTracking(et.EventEngineWasm),
		WithUseWasmInterpreter(config.UseWasmInterpreter),
	)
	provider := newLocalResolverProvider(resolverSupplierWithMaterialization, stateProvider, flagLogger, config.ClientSecret, logger, providerOpts...)
	return provider, nil
}

// newProviderForTest creates a provider with mocked StateProvider and FlagLogger for testing
func newProviderForTest(ctx context.Context, config ProviderTestConfig) (*LocalResolverProvider, error) {
	if config.StateProvider == nil {
		return nil, fmt.Errorf("StateProvider is required")
	}
	if config.FlagLogger == nil {
		return nil, fmt.Errorf("FlagLogger is required")
	}

	logger := config.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{
			Level: slog.LevelInfo,
		}))
	}

	materializationStore := config.MaterializationStore
	if materializationStore == nil {
		materializationStore = newUnsupportedMaterializationStore()
	}
	resolverSupplier := newLocalResolverSupplier(config.ResolverPoolSize, config.UseWasmInterpreter, nil)
	resolverSupplierWithMaterialization := wrapResolverSupplierWithMaterializations(resolverSupplier, materializationStore)
	providerOpts := buildProviderOptions(config.StatePollInterval, config.LogPollInterval, config.InitializationTimeout, config.DisableApplyDedup, config.DisableExposureCollection, config.DropStateBeforeValidation)
	provider := newLocalResolverProvider(resolverSupplierWithMaterialization, config.StateProvider, config.FlagLogger, config.ClientSecret, logger, providerOpts...)

	return provider, nil
}

func newLocalResolverSupplier(poolSize int, useWasmInterpreter bool, initLabels map[string]string) func(context.Context, lr.LogSink) lr.LocalResolver {
	cfg := lr.LocalResolverConfig{
		PoolSize:           poolSize,
		UseWasmInterpreter: useWasmInterpreter,
	}
	return func(ctx context.Context, logSink lr.LogSink) lr.LocalResolver {
		return newProviderTelemetryResolver(
			logSink,
			initLabels,
			func(providerLogSink lr.LogSink) lr.LocalResolver {
				return lr.NewLocalResolver(ctx, providerLogSink, cfg)
			},
		)
	}
}

// buildProviderOptions creates options slice from provider config
func buildProviderOptions(statePollInterval, logPollInterval, initializationTimeout time.Duration, disableApplyDedup, disableExposureCollection, dropStateBeforeValidation bool) []Option {
	var opts []Option
	if statePollInterval > 0 {
		opts = append(opts, WithStatePollInterval(statePollInterval))
	}
	if logPollInterval > 0 {
		opts = append(opts, WithLogPollInterval(logPollInterval))
	}
	if initializationTimeout > 0 {
		opts = append(opts, WithInitializationTimeout(initializationTimeout))
	}
	// Dedup is on by default, so only an explicit opt-out needs an option here.
	if disableApplyDedup {
		opts = append(opts, WithDisableApplyDedup())
	}
	if disableExposureCollection {
		opts = append(opts, WithDisableExposureCollection())
	}
	if dropStateBeforeValidation {
		opts = append(opts, WithDropStateBeforeValidation())
	}
	return opts
}
