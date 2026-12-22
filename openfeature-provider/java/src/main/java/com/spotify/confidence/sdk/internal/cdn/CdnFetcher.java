package com.spotify.confidence.sdk.internal.cdn;

import com.spotify.confidence.flags.wasm.v1.ClientModule;
import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.concurrent.atomic.AtomicReference;
import javax.crypto.Cipher;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Polls one credential's compiled resolver module from the Confidence module CDN, using ETags for
 * conditional requests. Port of the Go provider's internal/cdn fetcher; that file is the reference
 * for semantics.
 */
public final class CdnFetcher {

  /** The production module CDN. */
  public static final String DEFAULT_BASE_URL =
      "https://confidence-resolver-module-cdn.spotifycdn.com";

  private static final String AK_BASE_URL =
      "https://confidence-resolver-module-cdn-ak.spotifycdn.com";
  private static final String FA_BASE_URL =
      "https://confidence-resolver-module-cdn-fa.spotifycdn.com";

  private static final int NONCE_SIZE = 12;
  private static final int TAG_BITS = 128;

  /** A decrypted module. The wasm embeds the client secret: never log it or write it to disk. */
  public record FetchedModule(byte[] wasm, String logToken, String etag) {}

  private final List<String> urls;
  private final SecretKey key;
  private final HttpClient client;
  private final ProfileRegistration registration;
  private final AtomicReference<String> acceptedEtag = new AtomicReference<>();

  private boolean registered;

  /** Validates a hex-encoded AES-256 key. The error never includes the key. */
  public static byte[] parseKey(String hexKey) {
    if (hexKey == null || hexKey.length() != 64) {
      throw new IllegalArgumentException("encryption key must be 64 hexadecimal characters");
    }
    byte[] key = new byte[32];
    for (int i = 0; i < 64; i++) {
      int hi = hexValue(hexKey.charAt(i));
      int lo = hexValue(hexKey.charAt(++i));
      if (hi < 0 || lo < 0) {
        throw new IllegalArgumentException("encryption key must be hexadecimal");
      }
      key[i / 2] = (byte) ((hi << 4) | lo);
    }
    return key;
  }

  private static int hexValue(char c) {
    if (c >= '0' && c <= '9') {
      return c - '0';
    }
    if (c >= 'a' && c <= 'f') {
      return c - 'a' + 10;
    }
    if (c >= 'A' && c <= 'F') {
      return c - 'A' + 10;
    }
    return -1;
  }

  /**
   * Creates a fetcher for clientSecret. baseUrl may be empty (the production CDN); client may be
   * null (a default one).
   */
  public static CdnFetcher create(
      String clientSecret, byte[] key, String baseUrl, String profile, HttpClient client) {
    return new CdnFetcher(clientSecret, key, baseUrl, profile, client, null);
  }

  /** For tests: overrides where the profile registration request goes. */
  public static CdnFetcher createForTest(
      String clientSecret,
      byte[] key,
      String baseUrl,
      String profile,
      HttpClient client,
      String registrationUrl) {
    return new CdnFetcher(clientSecret, key, baseUrl, profile, client, registrationUrl);
  }

  CdnFetcher(
      String clientSecret,
      byte[] key,
      String baseUrl,
      String profile,
      HttpClient client,
      String registrationUrlForTesting) {
    if (key == null || key.length != 32) {
      throw new IllegalArgumentException("encryption key must be 32 bytes (AES-256)");
    }
    this.key = new SecretKeySpec(key, "AES");
    String primary =
        baseUrl == null || baseUrl.isEmpty() ? DEFAULT_BASE_URL : baseUrl.replaceFirst("/+$", "");
    List<String> bases =
        switch (primary) {
          case DEFAULT_BASE_URL -> List.of(primary, AK_BASE_URL, FA_BASE_URL);
          case AK_BASE_URL -> List.of(primary, FA_BASE_URL);
          case FA_BASE_URL -> List.of(primary, AK_BASE_URL);
          default -> List.of(primary);
        };
    this.client = client == null ? HttpClient.newHttpClient() : client;
    String path =
        "/modules/"
            + sha256Hex(clientSecret)
            + "/"
            + profile.toLowerCase(Locale.ROOT)
            + ".wasm.enc";
    this.urls = bases.stream().map(base -> base + path).toList();
    this.registration =
        new ProfileRegistration(clientSecret, profile, this.client, registrationUrlForTesting);
  }

  /** Fetches with the default 30-second request timeout. */
  public FetchedModule fetch() {
    return fetch(Duration.ofSeconds(30));
  }

  /**
   * Downloads and decrypts the module. Throws {@link NotModifiedException} when the module matches
   * the last accepted ETag. Call {@link #accept(String)} once the module is installed, so that a
   * module that fails to install is fetched again in full. The timeout is shared by all attempts
   * and any profile registration.
   */
  public synchronized FetchedModule fetch(Duration timeout) {
    if (Thread.currentThread().isInterrupted()) {
      throw new CdnException("module CDN: interrupted", new InterruptedException());
    }
    if (timeout.isZero() || timeout.isNegative()) {
      throw new IllegalArgumentException("module CDN timeout must be positive");
    }
    long remaining = timeout.toNanos();
    long now = System.nanoTime();
    long deadline = now + remaining;
    String etag = acceptedEtag.get();
    for (int i = 0; ; i++) {
      long attemptNanos = Math.max(1, remaining / (urls.size() - i));
      HttpRequest.Builder request =
          HttpRequest.newBuilder(URI.create(urls.get(i)))
              .timeout(Duration.ofNanos(attemptNanos))
              .GET();
      if (etag != null && !etag.isEmpty()) {
        request.header("If-None-Match", etag);
      }
      try {
        return fetchAttempt(request.build(), now + attemptNanos, deadline, i == 0);
      } catch (NotModifiedException | NotPublishedException | TerminalCdnException e) {
        throw e;
      } catch (CdnException e) {
        now = System.nanoTime();
        remaining = deadline - now;
        if (i + 1 == urls.size() || remaining <= 0 || Thread.currentThread().isInterrupted()) {
          throw e;
        }
      }
    }
  }

  private FetchedModule fetchAttempt(
      HttpRequest request, long attemptDeadline, long deadline, boolean primary) {
    final HttpResponse<byte[]> response;
    // Bound body download as well as the wait for response headers.
    var pending = client.sendAsync(request, HttpResponse.BodyHandlers.ofByteArray());
    try {
      response =
          pending.get(Math.max(0, attemptDeadline - System.nanoTime()), TimeUnit.NANOSECONDS);
    } catch (TimeoutException e) {
      pending.cancel(true);
      throw new CdnException("module CDN: request timed out", e);
    } catch (InterruptedException e) {
      pending.cancel(true);
      Thread.currentThread().interrupt();
      throw new CdnException("module CDN: interrupted", e);
    } catch (ExecutionException e) {
      if (e.getCause() instanceof IOException cause) {
        throw new CdnException("module CDN: " + cause.getMessage(), cause);
      }
      throw new TerminalCdnException("module CDN: request failed", e.getCause());
    }
    int status = response.statusCode();
    if (status == 304) {
      throw new NotModifiedException();
    }
    if (status == 404 && primary) {
      onMissing(deadline - System.nanoTime());
      throw new NotPublishedException();
    }
    if (status == 404
        || (status == 403 && urls.size() > 1)
        || status == 408
        || status == 429
        || status >= 500) {
      throw new CdnException("module CDN: " + status);
    }
    if (status != 200) {
      throw new TerminalCdnException("module CDN: " + status);
    }
    FetchedModule module = decrypt(response.body());
    return new FetchedModule(module.wasm(), module.logToken(), header(response, "ETag"));
  }

  private void onMissing(long remaining) {
    if (!registered && remaining > 0) {
      try {
        registration.register(Duration.ofNanos(remaining));
        registered = true;
      } catch (CdnException e) {
        throw new NotPublishedException(e);
      }
    }
  }

  /** Records etag as installed. Later fetches are conditional on it. */
  public void accept(String etag) {
    acceptedEtag.set(etag);
  }

  /**
   * Opens nonce(12) ‖ ciphertext ‖ tag(16) with empty associated data and decodes the ClientModule
   * inside. Artifact failures are terminal.
   */
  private FetchedModule decrypt(byte[] body) {
    if (body.length < NONCE_SIZE + TAG_BITS / 8) {
      throw new TerminalCdnException("module artifact too short");
    }
    byte[] plain;
    try {
      Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
      cipher.init(Cipher.DECRYPT_MODE, key, new GCMParameterSpec(TAG_BITS, body, 0, NONCE_SIZE));
      plain = cipher.doFinal(body, NONCE_SIZE, body.length - NONCE_SIZE);
    } catch (GeneralSecurityException e) {
      throw new TerminalCdnException("module artifact failed to decrypt (wrong encryption key?)");
    }
    ClientModule artifact;
    try {
      artifact = ClientModule.parseFrom(plain);
    } catch (IOException e) {
      throw new TerminalCdnException("module artifact: " + e.getMessage(), e);
    }
    if (artifact.getModule().isEmpty() || artifact.getLogToken().isEmpty()) {
      throw new TerminalCdnException("module artifact is missing its module or log token");
    }
    return new FetchedModule(artifact.getModule().toByteArray(), artifact.getLogToken(), null);
  }

  private static String header(HttpResponse<byte[]> response, String name) {
    return response.headers().firstValue(name).orElse("");
  }

  private static String sha256Hex(String value) {
    try {
      MessageDigest digest = MessageDigest.getInstance("SHA-256");
      byte[] sum = digest.digest(value.getBytes(StandardCharsets.UTF_8));
      StringBuilder hex = new StringBuilder(64);
      for (byte b : sum) {
        hex.append(String.format("%02x", b));
      }
      return hex.toString();
    } catch (GeneralSecurityException e) {
      throw new IllegalStateException("SHA-256 unavailable", e);
    }
  }
}
