package com.spotify.confidence.sdk.internal.ingest;

import com.google.protobuf.ByteString;
import com.spotify.confidence.flags.resolver.v1.IngestFlagLogsRequest;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.nio.charset.StandardCharsets;
import java.util.Base64;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.concurrent.ArrayBlockingQueue;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;

/**
 * Sends batches from a bounded queue on a background thread. Batches the queue can't hold are
 * dropped and counted rather than blocking the caller, which may be inside a WASM call.
 *
 * <p>Port of the Go provider's internal/ingest shipper; that file is the reference.
 */
public final class LogShipper {

  /** The regionless production ingestion host. */
  public static final String DEFAULT_BASE_URL = "https://ingestion.confidence.dev";

  /** The Cloudflare ingestor, the fallback destination tried when the primary gives up. */
  public static final String DEFAULT_FALLBACK_BASE_URL =
      "https://epx-flags-logs.experimentation-platform.workers.dev";

  private static final String PATH = "/v1/flagLogs:write";
  private static final String FALLBACK_PATH = "/v1/flagLogs:ingest";
  private static final Duration ATTEMPT_TIMEOUT = Duration.ofSeconds(5);
  private static final int MAX_ATTEMPTS = 3;

  /** For tests: the backoff between attempts, in milliseconds. */
  volatile long backoffMillis = 200;

  private record Batch(byte[] body, String token) {}

  /** The secondary destination: the Cloudflare ingestor, which partitions storage per account. */
  private record Fallback(String url, String clientSecret) {}

  private final String url;
  private final HttpClient client;
  private final Fallback fallback;
  private final ArrayBlockingQueue<Batch> queue;
  private final CountDownLatch done = new CountDownLatch(1);
  private final AtomicBoolean closed = new AtomicBoolean();
  private final Object enqueueLock = new Object();
  private final AtomicLong dropped = new AtomicLong();
  private final AtomicLong failed = new AtomicLong();
  private final Consumer<Throwable> report;

  /**
   * Creates a shipper; baseUrl may be empty (production ingestion), client null (a default one),
   * queueSize zero (64 batches), report null (ignore delivery failures).
   */
  public LogShipper(String baseUrl, HttpClient client, int queueSize, Consumer<Throwable> report) {
    this(baseUrl, client, queueSize, report, null, null);
  }

  /**
   * Creates a shipper. A non-empty {@code clientSecret} enables the Cloudflare ingestor fallback:
   * a batch the primary endpoint gives up on is re-wrapped with the account id taken from the log
   * token's signed {@code sub} claim and retried there. {@code fallbackBaseUrl} is a test
   * override; empty uses the production host.
   */
  public LogShipper(
      String baseUrl,
      HttpClient client,
      int queueSize,
      Consumer<Throwable> report,
      String clientSecret,
      String fallbackBaseUrl) {
    this.url = (baseUrl == null || baseUrl.isEmpty() ? DEFAULT_BASE_URL : baseUrl) + PATH;
    this.fallback =
        clientSecret == null || clientSecret.isEmpty()
            ? null
            : new Fallback(
                (fallbackBaseUrl == null || fallbackBaseUrl.isEmpty()
                        ? DEFAULT_FALLBACK_BASE_URL
                        : fallbackBaseUrl)
                    + FALLBACK_PATH,
                clientSecret);
    this.client = client == null ? HttpClient.newHttpClient() : client;
    this.queue = new ArrayBlockingQueue<>(queueSize <= 0 ? 64 : queueSize);
    this.report = report == null ? t -> {} : report;
    Thread delivery = new Thread(this::run, "confidence-log-shipper");
    delivery.setDaemon(true);
    delivery.start();
  }

  /**
   * Queues body for delivery with token, without blocking. Returns false if the batch was dropped
   * because the queue is full or the shipper is closed.
   */
  public boolean enqueue(byte[] body, String token) {
    synchronized (enqueueLock) {
      if (closed.get()) {
        dropped.incrementAndGet();
        return false;
      }
      if (queue.offer(new Batch(body, token))) {
        return true;
      }
    }
    dropped.incrementAndGet();
    return false;
  }

  /** Batches never sent because the queue was full or closed. */
  public long dropped() {
    return dropped.get();
  }

  /** Batches given up on after a rejection or exhausted retries. */
  public long failed() {
    return failed.get();
  }

  /**
   * Stops accepting batches and waits for the queue to drain, up to the timeout. Returns false when
   * the timeout ended before the queue drained.
   */
  public boolean close(Duration timeout) {
    synchronized (enqueueLock) {
      closed.set(true);
    }
    try {
      return done.await(timeout.toNanos(), TimeUnit.NANOSECONDS);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return false;
    }
  }

  private void run() {
    try {
      while (true) {
        Batch batch = queue.poll(100, TimeUnit.MILLISECONDS);
        if (batch != null) {
          Throwable error = send(batch);
          if (error != null) {
            failed.incrementAndGet();
            report.accept(error);
          }
        } else if (closed.get() && queue.isEmpty()) {
          return;
        }
      }
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    } finally {
      done.countDown();
    }
  }

  /**
   * Retries retryable failures (429, 5xx, network) up to {@link #MAX_ATTEMPTS} times per
   * destination.
   */
  private Throwable send(Batch batch) {
    Throwable error = deliver(url, "Bearer " + batch.token(), batch.body());
    if (error == null || fallback == null) {
      return error;
    }
    // The primary gave up after its retries: re-wrap the batch for the Cloudflare ingestor
    // and give the fallback the same retry budget. The account comes from the log token's
    // signed `sub` claim — the same claim the ingestor's verifier treats as the account —
    // so no configuration is needed.
    String accountId = accountFromLogToken(batch.token());
    if (accountId == null) {
      return new RuntimeException(
          "flag logs: fallback disabled, the log token carries no account", error);
    }
    byte[] wrapped =
        IngestFlagLogsRequest.newBuilder()
            .setAccountId(accountId)
            .setBatch(ByteString.copyFrom(batch.body()))
            .build()
            .toByteArray();
    Throwable fallbackError =
        deliver(fallback.url(), "ClientSecret " + fallback.clientSecret(), wrapped);
    if (fallbackError == null) {
      return null;
    }
    return new RuntimeException(
        "flag logs: primary and fallback both failed ("
            + error.getMessage()
            + "; "
            + fallbackError.getMessage()
            + ")",
        fallbackError);
  }

  /** One destination's retry loop; returns the last error, or {@code null} when delivered. */
  private Throwable deliver(String url, String auth, byte[] body) {
    Throwable error = null;
    for (int attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        try {
          Thread.sleep(backoffMillis << (attempt - 1));
        } catch (InterruptedException e) {
          Thread.currentThread().interrupt();
          return e;
        }
      }
      error = post(url, auth, body);
      if (error == null || !retryable(error)) {
        return error;
      }
    }
    return error;
  }

  /**
   * Extracts the account name from the log token's JWT {@code sub} claim. The signature is
   * not checked: the claim is compiler-signed, and the request is authenticated by the
   * client secret; the account only names the storage partition.
   */
  static String accountFromLogToken(String token) {
    String[] parts = token.split("\\.");
    if (parts.length < 2) {
      return null;
    }
    try {
      // Minimal claim read: the payload is compiler-generated JSON whose `sub`
      // names the account. Anything unreadable disables the fallback.
      String json =
          new String(Base64.getUrlDecoder().decode(parts[1]), StandardCharsets.UTF_8);
      int key = json.indexOf("\"sub\"");
      if (key < 0) {
        return null;
      }
      int colon = json.indexOf(':', key + 5);
      int open = json.indexOf('"', colon + 1);
      int close = json.indexOf('"', open + 1);
      if (colon < 0 || open < 0 || close < 0) {
        return null;
      }
      String sub = json.substring(open + 1, close);
      return sub.isEmpty() ? null : sub;
    } catch (RuntimeException e) {
      return null;
    }
  }

  static boolean retryable(Throwable error) {
    return error instanceof IOException; // network problems; status codes carry the flag
  }

  /** Posts one batch; a retryable flag is carried by the exception's subtype. */
  private Throwable post(String url, String auth, byte[] body) {
    HttpRequest request =
        HttpRequest.newBuilder(URI.create(url))
            .timeout(ATTEMPT_TIMEOUT)
            .header("Content-Type", "application/x-protobuf")
            .header("Authorization", auth)
            .POST(HttpRequest.BodyPublishers.ofByteArray(body))
            .build();
    try {
      HttpResponse<Void> response = client.send(request, HttpResponse.BodyHandlers.discarding());
      int status = response.statusCode();
      if (status < 300) {
        return null;
      }
      String message = "flag logs: HTTP " + status;
      if (status == 429 || status >= 500) {
        return new IOException(message); // retryable
      }
      return new RuntimeException("flag logs rejected: HTTP " + status);
    } catch (IOException e) {
      return new IOException("flag logs: " + e.getMessage(), e); // retryable
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      return e;
    }
  }
}
