package com.spotify.confidence.sdk.internal.ingest;

import static org.assertj.core.api.Assertions.assertThat;

import com.spotify.confidence.flags.resolver.v1.IngestFlagLogsRequest;
import com.sun.net.httpserver.HttpServer;
import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.http.HttpClient;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;

/** Ports the Go shipper tests: verbatim delivery, retries, drops, and the close deadline. */
class LogShipperTest {

  private final List<FakeIngest> servers = new ArrayList<>();

  @AfterEach
  void stop() {
    servers.forEach(FakeIngest::close);
  }

  private LogShipper newShipper(int queueSize) {
    FakeIngest server = new FakeIngest();
    servers.add(server);
    LogShipper shipper = new LogShipper(server.url(), server.client(), queueSize, t -> {});
    shipper.backoffMillis = 1;
    return shipper;
  }

  /** A shipper with the Cloudflare ingestor fallback pointed at a second fake server. */
  private LogShipper newTwoDestShipper(FakeIngest primary, FakeIngest fallback) {
    servers.add(primary);
    servers.add(fallback);
    LogShipper shipper =
        new LogShipper(primary.url(), primary.client(), 0, t -> {}, "s3cret", fallback.url());
    shipper.backoffMillis = 1;
    return shipper;
  }

  /** A bare Ed25519-shaped JWT whose signed {@code sub} claim names the account. */
  private static String logToken(String account) {
    String payload = "{\"sub\":\"" + account + "\",\"scope\":\"logs:write\"}";
    return "eyJhbGciOiJFZDI1NTE5IiwidHlwIjoiSldUIn0."
        + Base64.getUrlEncoder()
            .withoutPadding()
            .encodeToString(payload.getBytes(StandardCharsets.UTF_8))
        + ".c2lnbmF0dXJl";
  }

  @Test
  void fallsBackAfterThePrimaryExhaustsItsRetries() throws Exception {
    FakeIngest primary = new FakeIngest(List.of(503, 503, 503), false);
    FakeIngest fallback = new FakeIngest();
    LogShipper shipper = newTwoDestShipper(primary, fallback);
    assertThat(shipper.enqueue("batch-1".getBytes(StandardCharsets.UTF_8), logToken("acc-1")))
        .isTrue();
    assertThat(shipper.close(Duration.ofSeconds(10))).isTrue();
    assertThat(primary.requests()).hasSize(3);
    assertThat(fallback.requests()).hasSize(1);
    Request sent = fallback.requests().get(0);
    assertThat(sent.path()).isEqualTo("/v1/flagLogs:ingest");
    assertThat(sent.auth()).isEqualTo("ClientSecret s3cret");
    assertThat(sent.contentType()).isEqualTo("application/x-protobuf");
    IngestFlagLogsRequest wrapped =
        IngestFlagLogsRequest.parseFrom(sent.body().getBytes(StandardCharsets.UTF_8));
    assertThat(wrapped.getAccountId()).isEqualTo("acc-1");
    assertThat(wrapped.getBatch().toByteArray())
        .isEqualTo("batch-1".getBytes(StandardCharsets.UTF_8));
    assertThat(shipper.failed()).isZero();
  }

  @Test
  void retriesTheFallbackBeforeGivingUp() {
    FakeIngest primary = new FakeIngest(List.of(503, 503, 503), false);
    FakeIngest fallback = new FakeIngest(503, 503);
    LogShipper shipper = newTwoDestShipper(primary, fallback);
    assertThat(shipper.enqueue("b".getBytes(StandardCharsets.UTF_8), logToken("acc-1"))).isTrue();
    assertThat(shipper.close(Duration.ofSeconds(10))).isTrue();
    assertThat(fallback.requests()).hasSize(3);
    assertThat(shipper.failed()).isZero();
  }

  /**
   * A non-retryable rejection from the primary is still a primary failure: the fallback is tried.
   */
  @Test
  void nonRetryablePrimaryStillFallsBack() {
    FakeIngest primary = new FakeIngest(400);
    FakeIngest fallback = new FakeIngest();
    LogShipper shipper = newTwoDestShipper(primary, fallback);
    assertThat(shipper.enqueue("b".getBytes(StandardCharsets.UTF_8), logToken("acc-1"))).isTrue();
    assertThat(shipper.close(Duration.ofSeconds(10))).isTrue();
    assertThat(primary.requests()).hasSize(1);
    assertThat(fallback.requests()).hasSize(1);
    assertThat(shipper.failed()).isZero();
  }

  @Test
  void noFallbackWhenTokenHasNoAccount() {
    FakeIngest primary = new FakeIngest(List.of(503, 503, 503), false);
    FakeIngest fallback = new FakeIngest();
    LogShipper shipper = newTwoDestShipper(primary, fallback);
    // "t" is not a JWT: the fallback cannot know which account to attribute the batch to.
    assertThat(shipper.enqueue("b".getBytes(StandardCharsets.UTF_8), "t")).isTrue();
    assertThat(shipper.close(Duration.ofSeconds(10))).isTrue();
    assertThat(primary.requests()).hasSize(3);
    assertThat(fallback.requests()).isEmpty();
    assertThat(shipper.failed()).isEqualTo(1);
  }

  @Test
  void bothDestinationsFailCountsOnce() {
    FakeIngest primary = new FakeIngest(List.of(503, 503, 503), false);
    FakeIngest fallback = new FakeIngest(List.of(503, 503, 503), false);
    LogShipper shipper = newTwoDestShipper(primary, fallback);
    assertThat(shipper.enqueue("b".getBytes(StandardCharsets.UTF_8), logToken("acc-1"))).isTrue();
    assertThat(shipper.close(Duration.ofSeconds(10))).isTrue();
    assertThat(primary.requests()).hasSize(3);
    assertThat(fallback.requests()).hasSize(3);
    assertThat(shipper.failed()).isEqualTo(1);
  }

  @Test
  void shipsVerbatimWithToken() {
    FakeIngest server = new FakeIngest();
    servers.add(server);
    LogShipper shipper = new LogShipper(server.url(), server.client(), 0, t -> {});
    shipper.backoffMillis = 1;
    assertThat(shipper.enqueue("batch-1".getBytes(), "tok-a")).isTrue();
    assertThat(shipper.enqueue("batch-2".getBytes(), "tok-b")).isTrue();
    assertThat(shipper.close(Duration.ofSeconds(10))).isTrue();
    assertThat(server.requests())
        .containsExactly(
            new Request("/v1/flagLogs:write", "Bearer tok-a", "application/x-protobuf", "batch-1"),
            new Request("/v1/flagLogs:write", "Bearer tok-b", "application/x-protobuf", "batch-2"));
  }

  @Test
  void retriesRetryableStatusesAndDropsRejections() {
    record Case(String name, List<Integer> statuses, int requests, long failed) {}
    List<Case> cases =
        List.of(
            new Case("5xx then ok", List.of(503, 500), 3, 0),
            new Case("429 then ok", List.of(429), 2, 0),
            new Case("exhausted", List.of(503, 503, 503), 3, 1),
            new Case("4xx is not retried", List.of(400), 1, 1));
    for (Case c : cases) {
      FakeIngest server = new FakeIngest(c.statuses(), false);
      servers.add(server);
      LogShipper shipper = new LogShipper(server.url(), server.client(), 0, t -> {});
      shipper.backoffMillis = 1;
      assertThat(shipper.enqueue("b".getBytes(), "t")).isTrue();
      assertThat(shipper.close(Duration.ofSeconds(10))).as(c.name()).isTrue();
      assertThat(server.requests()).as(c.name()).hasSize(c.requests());
      assertThat(shipper.failed()).as(c.name()).isEqualTo(c.failed());
    }
  }

  @Test
  void aFullQueueDropsWithoutBlocking() throws Exception {
    FakeIngest server = new FakeIngest(List.of(), true); // every request blocks until released
    servers.add(server);
    LogShipper shipper = new LogShipper(server.url(), server.client(), 1, t -> {});
    shipper.backoffMillis = 1;
    int sent = 0;
    for (int i = 0; i < 10; i++) {
      if (shipper.enqueue("b".getBytes(), "t")) {
        sent++;
      }
    }
    // One batch in flight (blocked in the server), one queued; the rest dropped.
    assertThat(shipper.dropped()).isGreaterThanOrEqualTo(8);
    assertThat(sent + shipper.dropped()).isEqualTo(10);
    server.release();
    assertThat(shipper.close(Duration.ofSeconds(10))).isTrue();
    assertThat(shipper.enqueue("late".getBytes(), "t"))
        .as("enqueue after close accepted")
        .isFalse();
    assertThat(shipper.dropped()).isEqualTo(10 - sent + 1);
  }

  @Test
  void closeHonoursTheDeadline() throws Exception {
    FakeIngest server = new FakeIngest(List.of(), true); // stalls the delivery thread
    servers.add(server);
    LogShipper shipper = new LogShipper(server.url(), server.client(), 0, t -> {});
    shipper.backoffMillis = 1;
    assertThat(shipper.enqueue("b".getBytes(), "t")).isTrue();
    long started = System.nanoTime();
    boolean drained = shipper.close(Duration.ofMillis(20));
    long waited = System.nanoTime() - started;
    assertThat(drained).isFalse();
    assertThat(waited).isLessThan(Duration.ofSeconds(5).toNanos()); // didn't wait for the post
    server.release();
    // The delivery thread finishes on its own; the shipper is done draining afterwards.
    assertThat(shipper.close(Duration.ofSeconds(10))).isTrue();
  }

  // ---------------------------------------------------------------- the fake ingestion server

  record Request(String path, String auth, String contentType, String body) {}

  /** Serves statuses in order (200 once exhausted), records requests, and can stall. */
  private static final class FakeIngest implements AutoCloseable {

    private final HttpServer server;
    private final HttpClient client = HttpClient.newHttpClient();
    private final List<Integer> statuses = new ArrayList<>();
    private final List<Request> requests = new ArrayList<>();
    private final CountDownLatch release = new CountDownLatch(1);
    private final boolean stall;

    FakeIngest(Integer... statuses) {
      this(List.of(statuses), false);
    }

    FakeIngest(List<Integer> initialStatuses, boolean stall) {
      this.statuses.addAll(initialStatuses);
      this.stall = stall;
      try {
        server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
      } catch (IOException e) {
        throw new IllegalStateException("bind", e);
      }
      server.createContext(
          "/",
          exchange -> {
            if (stall) {
              try {
                release.await();
              } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
              }
            }
            byte[] body = exchange.getRequestBody().readAllBytes();
            int status = statuses.isEmpty() ? 200 : statuses.remove(0);
            synchronized (requests) {
              requests.add(
                  new Request(
                      exchange.getRequestURI().getPath(),
                      exchange.getRequestHeaders().getFirst("Authorization"),
                      exchange.getRequestHeaders().getFirst("Content-Type"),
                      new String(body, StandardCharsets.UTF_8)));
            }
            exchange.sendResponseHeaders(status, -1);
            exchange.close();
          });
      server.start();
    }

    List<Request> requests() {
      synchronized (requests) {
        return List.copyOf(requests);
      }
    }

    void release() {
      release.countDown();
    }

    String url() {
      return "http://127.0.0.1:" + server.getAddress().getPort();
    }

    HttpClient client() {
      return client;
    }

    @Override
    public void close() {
      server.stop(0);
    }
  }
}
