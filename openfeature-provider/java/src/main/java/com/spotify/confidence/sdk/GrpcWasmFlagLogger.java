package com.spotify.confidence.sdk;

import static com.spotify.confidence.sdk.GrpcUtil.createConfidenceChannel;

import com.google.common.annotations.VisibleForTesting;
import com.spotify.confidence.sdk.flags.admin.v1.LogDestination;
import com.spotify.confidence.sdk.flags.resolver.v1.IngestFlagLogsRequest;
import com.spotify.confidence.sdk.flags.resolver.v1.InternalFlagLoggerServiceGrpc;
import com.spotify.confidence.sdk.flags.resolver.v1.TelemetryData;
import com.spotify.confidence.sdk.flags.resolver.v1.WriteFlagLogsRequest;
import io.grpc.*;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.time.Duration;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

@FunctionalInterface
interface FlagLogWriter {
  void write(WriteFlagLogsRequest request);
}

public class GrpcWasmFlagLogger implements WasmFlagLogger {
  private static final Logger logger = LoggerFactory.getLogger(GrpcWasmFlagLogger.class);
  private static final Duration DEFAULT_SHUTDOWN_TIMEOUT = Duration.ofSeconds(10);
  private static final int STATS_WINDOW = 10;
  private static final String CLOUDFLARE_INGEST_URL =
      "https://epx-flags-logs.experimentation-platform.workers.dev/v1/flagLogs:ingest";
  private final InternalFlagLoggerServiceGrpc.InternalFlagLoggerServiceBlockingStub stub;
  private final ExecutorService executorService;
  private final FlagLogWriter writer;
  private final Duration shutdownTimeout;
  private final AtomicLong attempts = new AtomicLong();
  private final AtomicLong failures = new AtomicLong();
  private final AtomicLong telemetryFlushSucceeded = new AtomicLong();
  private final AtomicLong telemetryFlushFailed = new AtomicLong();
  private final AtomicLong restoredEventsPublished = new AtomicLong();
  private final AtomicLong restoredEventBatchesSucceeded = new AtomicLong();
  private final AtomicLong restoredEventBatchesFailed = new AtomicLong();
  private final AtomicLong restoredEventsRejected = new AtomicLong();
  private final String clientSecret;
  private final HttpClientFactory httpClientFactory;
  private final AtomicReference<List<LogDestination>> logDestinations =
      new AtomicReference<>(Collections.emptyList());
  private final AtomicReference<String> accountId = new AtomicReference<>("");
  private ManagedChannel channel;

  @VisibleForTesting
  public GrpcWasmFlagLogger(String clientSecret, FlagLogWriter writer) {
    this.clientSecret = clientSecret;
    this.httpClientFactory = new DefaultHttpClientFactory();
    this.stub = createAuthStub(new DefaultChannelFactory(), clientSecret);
    this.executorService = Executors.newCachedThreadPool();
    this.writer = writer;
    this.shutdownTimeout = DEFAULT_SHUTDOWN_TIMEOUT;
  }

  @VisibleForTesting
  public GrpcWasmFlagLogger(String clientSecret, FlagLogWriter writer, Duration shutdownTimeout) {
    this.clientSecret = clientSecret;
    this.httpClientFactory = new DefaultHttpClientFactory();
    this.stub = createAuthStub(new DefaultChannelFactory(), clientSecret);
    this.executorService = Executors.newCachedThreadPool();
    this.writer = writer;
    this.shutdownTimeout = shutdownTimeout;
  }

  public GrpcWasmFlagLogger(
      String clientSecret, ChannelFactory channelFactory, HttpClientFactory httpClientFactory) {
    this.clientSecret = clientSecret;
    this.httpClientFactory = httpClientFactory;
    this.stub = createAuthStub(channelFactory, clientSecret);
    this.executorService = Executors.newCachedThreadPool();
    this.shutdownTimeout = DEFAULT_SHUTDOWN_TIMEOUT;
    this.writer =
        request ->
            executorService.submit(
                () -> {
                  sendWithFailover(request);
                  if (attempts.incrementAndGet() % STATS_WINDOW == 0) {
                    long failCount = failures.getAndSet(0);
                    if (failCount > 0) {
                      logger.warn("Flag log write failures: {}/{}", failCount, STATS_WINDOW);
                    }
                  }
                });
  }

  /** Kept for backward compatibility. Uses default HTTP client factory. */
  public GrpcWasmFlagLogger(String clientSecret, ChannelFactory channelFactory) {
    this(clientSecret, channelFactory, new DefaultHttpClientFactory());
  }

  @Override
  public void updateLogRouting(List<LogDestination> destinations, String accountId) {
    this.logDestinations.set(destinations);
    this.accountId.set(accountId);
    logger.debug("Updated log routing: destinations={}, accountId={}", destinations, accountId);
  }

  private InternalFlagLoggerServiceGrpc.InternalFlagLoggerServiceBlockingStub createAuthStub(
      ChannelFactory channelFactory, String clientSecret) {
    this.channel = createConfidenceChannel(channelFactory);
    return addAuthInterceptor(InternalFlagLoggerServiceGrpc.newBlockingStub(channel), clientSecret);
  }

  @Override
  public void write(WriteFlagLogsRequest request) {
    if (request.getClientResolveInfoList().isEmpty()
        && request.getFlagAssignedList().isEmpty()
        && request.getFlagResolveInfoList().isEmpty()
        && !request.hasTelemetryData()) {
      logger.debug("Skipping empty flag log request");
      return;
    }

    writer.write(request);
  }

  /**
   * Sends the log request with a fixed delivery policy: Spotify Edge first, then the Cloudflare
   * ingestor as fallback on any failure. The CDN-advertised destinations do not change this order.
   */
  private void sendWithFailover(WriteFlagLogsRequest request) {
    try {
      sendToEdge(request);
      telemetryFlushSucceeded.incrementAndGet();
      logger.debug(
          "Successfully sent flag log via {} with {} assigned, {} client_resolve_info, {} flag_resolve_info",
          LogDestination.LOG_DESTINATION_SPOTIFY_EDGE,
          request.getFlagAssignedCount(),
          request.getClientResolveInfoCount(),
          request.getFlagResolveInfoCount());
    } catch (Exception primaryEx) {
      logger.warn(
          "Primary destination {} failed, trying fallback {}",
          LogDestination.LOG_DESTINATION_SPOTIFY_EDGE,
          LogDestination.LOG_DESTINATION_CLOUDFLARE);
      try {
        sendToCloudflare(request);
        telemetryFlushSucceeded.incrementAndGet();
        logger.debug(
            "Successfully sent flag log via fallback {} with {} assigned, {} client_resolve_info, {} flag_resolve_info",
            LogDestination.LOG_DESTINATION_CLOUDFLARE,
            request.getFlagAssignedCount(),
            request.getClientResolveInfoCount(),
            request.getFlagResolveInfoCount());
      } catch (Exception fallbackEx) {
        failures.incrementAndGet();
        telemetryFlushFailed.incrementAndGet();
        restoreDrainedCounters(request);
        logger.warn(
            "Fallback destination {} also failed",
            LogDestination.LOG_DESTINATION_CLOUDFLARE,
            fallbackEx);
      }
    }
  }

  private void restoreDrainedCounters(WriteFlagLogsRequest request) {
    final TelemetryData td = request.getTelemetryData();
    if (td.hasFlush()) {
      telemetryFlushSucceeded.addAndGet(td.getFlush().getSucceeded());
      telemetryFlushFailed.addAndGet(td.getFlush().getFailed());
    }
    if (td.hasEvents()) {
      restoredEventsPublished.addAndGet(td.getEvents().getPublished());
      restoredEventBatchesSucceeded.addAndGet(td.getEvents().getBatchesSucceeded());
      restoredEventBatchesFailed.addAndGet(td.getEvents().getBatchesFailed());
      restoredEventsRejected.addAndGet(td.getEvents().getEventsRejected());
    }
  }

  private void sendToEdge(WriteFlagLogsRequest request) {
    stub.clientWriteFlagLogs(request);
  }

  private static final int INGEST_MAX_ATTEMPTS = 3;
  private static final long INGEST_BASE_BACKOFF_MILLIS = 200;

  /** Marks an ingest failure a retry might fix: transport problems and 429/5xx answers. */
  private static final class RetryableIngestException extends RuntimeException {
    RetryableIngestException(String message) {
      super(message);
    }

    RetryableIngestException(String message, Throwable cause) {
      super(message, cause);
    }
  }

  /** Sends to the Cloudflare ingestor, retrying transient failures like the gRPC edge path. */
  private void sendToCloudflare(WriteFlagLogsRequest request) {
    final IngestFlagLogsRequest ingestRequest =
        IngestFlagLogsRequest.newBuilder().setAccountId(accountId.get()).setBatch(request).build();
    final byte[] body = ingestRequest.toByteArray();

    RuntimeException last = null;
    for (int attempt = 0; attempt < INGEST_MAX_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        try {
          Thread.sleep(INGEST_BASE_BACKOFF_MILLIS << (attempt - 1));
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          throw new RuntimeException("Interrupted while retrying the Cloudflare ingest", e);
        }
      }
      try {
        postToCloudflare(body);
        return;
      } catch (RetryableIngestException e) {
        last = e;
      }
    }
    throw last;
  }

  /** One ingest attempt; a retryable flag is carried by the exception's subtype. */
  private void postToCloudflare(byte[] body) {
    try {
      final HttpURLConnection conn = httpClientFactory.create(CLOUDFLARE_INGEST_URL);
      conn.setRequestMethod("POST");
      conn.setDoOutput(true);
      conn.setRequestProperty("Content-Type", "application/protobuf");
      conn.setRequestProperty("Authorization", "ClientSecret " + clientSecret);
      conn.setRequestProperty("Content-Length", String.valueOf(body.length));

      try (OutputStream os = conn.getOutputStream()) {
        os.write(body);
      }

      final int responseCode = conn.getResponseCode();
      if (responseCode == 429 || responseCode >= 500) {
        throw new RetryableIngestException("Cloudflare ingest returned HTTP " + responseCode);
      }
      if (responseCode < 200 || responseCode >= 300) {
        throw new RuntimeException("Cloudflare ingest returned HTTP " + responseCode);
      }
    } catch (RetryableIngestException e) {
      throw e;
    } catch (RuntimeException e) {
      throw e;
    } catch (Exception e) {
      // Transport problems (DNS, connect, TLS) may succeed on a retry.
      throw new RetryableIngestException("Failed to send flag logs to Cloudflare", e);
    }
  }

  @Override
  public long[] drainFlushCounters() {
    return new long[] {telemetryFlushSucceeded.getAndSet(0), telemetryFlushFailed.getAndSet(0)};
  }

  @Override
  public long[] drainRestoredEventCounters() {
    return new long[] {
      restoredEventsPublished.getAndSet(0),
      restoredEventBatchesSucceeded.getAndSet(0),
      restoredEventBatchesFailed.getAndSet(0),
      restoredEventsRejected.getAndSet(0)
    };
  }

  /**
   * Shutdown the executor service and wait for pending async writes to complete. This method will
   * block for up to the configured shutdown timeout (default 10 seconds) waiting for pending log
   * writes to complete. Call this when the application is shutting down.
   */
  @Override
  public void shutdown() {
    executorService.shutdown();
    try {
      if (!executorService.awaitTermination(shutdownTimeout.toMillis(), TimeUnit.MILLISECONDS)) {
        logger.warn(
            "Flag logger executor did not terminate within {} seconds, some logs may be lost",
            shutdownTimeout.getSeconds());
        executorService.shutdownNow();
      } else {
        logger.debug("Flag logger executor terminated gracefully");
      }
    } catch (InterruptedException e) {
      logger.warn("Interrupted while waiting for flag logger shutdown", e);
      executorService.shutdownNow();
      Thread.currentThread().interrupt();
    }

    if (channel != null) {
      channel.shutdown();
      try {
        if (!channel.awaitTermination(shutdownTimeout.toMillis(), TimeUnit.MILLISECONDS)) {
          logger.warn(
              "Channel did not terminate within {} seconds, forcing shutdown",
              shutdownTimeout.getSeconds());
          channel.shutdownNow();
        } else {
          logger.debug("Channel terminated gracefully");
        }
      } catch (InterruptedException e) {
        logger.warn("Interrupted while waiting for channel shutdown", e);
        channel.shutdownNow();
        Thread.currentThread().interrupt();
      }
    }

    httpClientFactory.shutdown();
  }

  private static InternalFlagLoggerServiceGrpc.InternalFlagLoggerServiceBlockingStub
      addAuthInterceptor(
          InternalFlagLoggerServiceGrpc.InternalFlagLoggerServiceBlockingStub stub,
          String clientSecret) {
    // Create a stub with authorization header interceptor
    return stub.withInterceptors(
        new ClientInterceptor() {
          @Override
          public <ReqT, RespT> ClientCall<ReqT, RespT> interceptCall(
              MethodDescriptor<ReqT, RespT> method, CallOptions callOptions, Channel next) {
            return new ForwardingClientCall.SimpleForwardingClientCall<ReqT, RespT>(
                next.newCall(method, callOptions)) {
              @Override
              public void start(Listener<RespT> responseListener, Metadata headers) {
                Metadata.Key<String> authKey =
                    Metadata.Key.of("authorization", Metadata.ASCII_STRING_MARSHALLER);
                headers.put(authKey, "ClientSecret " + clientSecret);
                super.start(responseListener, headers);
              }
            };
          }
        });
  }
}
