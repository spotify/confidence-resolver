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
import java.util.Locale;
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

  /** The fallback resolver base URL. */
  public static final String DEFAULT_FALLBACK_BASE_URL = "https://resolver.confidence.dev";

  private static final int NONCE_SIZE = 12;
  private static final int TAG_BITS = 128;

  /** A decrypted module. The wasm embeds the client secret: never log it or write it to disk. */
  public record FetchedModule(byte[] wasm, String logToken, String etag) {}

  private final String url;
  private final String fallbackUrl;
  private final String path;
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

  /** For tests: overrides where registration and fallback requests go. */
  public static CdnFetcher createForTest(
      String clientSecret,
      byte[] key,
      String baseUrl,
      String profile,
      HttpClient client,
      String registrationUrl,
      String fallbackUrl) {
    return new CdnFetcher(
        clientSecret, key, baseUrl, profile, client, registrationUrl, fallbackUrl);
  }

  /** For tests: overrides where the profile registration request goes. */
  public static CdnFetcher createForTest(
      String clientSecret,
      byte[] key,
      String baseUrl,
      String profile,
      HttpClient client,
      String registrationUrl) {
    return new CdnFetcher(clientSecret, key, baseUrl, profile, client, registrationUrl, null);
  }

  CdnFetcher(
      String clientSecret,
      byte[] key,
      String baseUrl,
      String profile,
      HttpClient client,
      String registrationUrlForTesting) {
    this(clientSecret, key, baseUrl, profile, client, registrationUrlForTesting, null);
  }

  CdnFetcher(
      String clientSecret,
      byte[] key,
      String baseUrl,
      String profile,
      HttpClient client,
      String registrationUrlForTesting,
      String fallbackUrlForTesting) {
    if (key == null || key.length != 32) {
      throw new IllegalArgumentException("encryption key must be 32 bytes (AES-256)");
    }
    this.key = new SecretKeySpec(key, "AES");
    boolean isDefaultCdn =
        baseUrl == null
            || baseUrl.isEmpty()
            || baseUrl.replaceFirst("/+$", "").equals(DEFAULT_BASE_URL);
    if (baseUrl == null || baseUrl.isEmpty()) {
      baseUrl = DEFAULT_BASE_URL;
    }
    this.client = client == null ? HttpClient.newHttpClient() : client;
    String sum = sha256Hex(clientSecret);
    String cdnProfileName = profile.toLowerCase(Locale.ROOT);
    this.path = "/modules/" + sum + "/" + cdnProfileName + ".wasm.enc";
    this.url = baseUrl.replaceFirst("/+$", "") + this.path;
    if (fallbackUrlForTesting != null) {
      this.fallbackUrl = fallbackUrlForTesting.replaceFirst("/+$", "") + this.path;
    } else {
      this.fallbackUrl = isDefaultCdn ? DEFAULT_FALLBACK_BASE_URL + this.path : null;
    }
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
   * module that fails to install is fetched again in full. The timeout bounds one attempt, so a
   * stalling CDN cannot wedge the caller past its own deadline.
   */
  public synchronized FetchedModule fetch(Duration timeout) {
    if (Thread.currentThread().isInterrupted()) {
      throw new CdnException("module CDN: interrupted", new InterruptedException());
    }
    long deadline = System.nanoTime() + timeout.toNanos();
    Duration primaryTimeout =
        fallbackUrl != null ? Duration.ofNanos(Math.max(1, timeout.toNanos() / 2)) : timeout;
    try {
      return fetchPrimary(primaryTimeout, deadline);
    } catch (NotModifiedException | NotPublishedException | TerminalCdnException e) {
      throw e;
    } catch (CdnException e) {
      if (Thread.currentThread().isInterrupted()
          || fallbackUrl == null
          || System.nanoTime() >= deadline) {
        throw e;
      }
      return fetchFallback(Duration.ofNanos(Math.max(1, deadline - System.nanoTime())));
    }
  }

  private FetchedModule fetchPrimary(Duration timeout, long deadline) {
    HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(url)).timeout(timeout).GET();
    String etag = acceptedEtag.get();
    if (etag != null && !etag.isEmpty()) {
      request.header("If-None-Match", etag);
    }
    final HttpResponse<byte[]> response;
    try {
      response = client.send(request.build(), HttpResponse.BodyHandlers.ofByteArray());
    } catch (IOException e) {
      throw new CdnException("module CDN: " + e.getMessage(), e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new CdnException("module CDN: interrupted", e);
    }
    int status = response.statusCode();
    if (status == 304) {
      throw new NotModifiedException();
    }
    if (status == 404) {
      onMissing(deadline - System.nanoTime());
      throw new NotPublishedException();
    }
    if (status == 408 || status == 429 || status >= 500) {
      throw new CdnException("module CDN: " + status);
    }
    if (status != 200) {
      throw new TerminalCdnException("module CDN: " + status);
    }
    FetchedModule module = decrypt(response.body());
    return new FetchedModule(module.wasm(), module.logToken(), header(response, "ETag"));
  }

  private FetchedModule fetchFallback(Duration timeout) {
    long deadline = System.nanoTime() + timeout.toNanos();
    long routeRemaining = deadline - System.nanoTime();
    if (routeRemaining <= 0) {
      throw new CdnException("module fallback route: timed out before request");
    }
    HttpRequest.Builder request =
        HttpRequest.newBuilder(URI.create(fallbackUrl))
            .timeout(Duration.ofNanos(routeRemaining))
            .GET();
    String etag = acceptedEtag.get();
    if (etag != null && !etag.isEmpty()) {
      request.header("If-None-Match", etag);
    }
    final HttpResponse<byte[]> response;
    try {
      response = client.send(request.build(), HttpResponse.BodyHandlers.ofByteArray());
    } catch (IOException e) {
      throw new CdnException("module fallback route: " + e.getMessage(), e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new CdnException("module fallback route: interrupted", e);
    }

    if (response.statusCode() != 307) {
      throw new CdnException("module fallback route: " + response.statusCode());
    }

    String location = header(response, "Location");
    if (location.isEmpty()) {
      throw new CdnException("module fallback: missing Location header");
    }

    URI locationUri;
    try {
      locationUri = URI.create(location);
    } catch (IllegalArgumentException e) {
      throw new CdnException("module fallback: invalid redirect location", e);
    }

    String expectedPath = "/confidence-per-client-modules" + path;
    if (!"https".equalsIgnoreCase(locationUri.getScheme())
        || !"storage.googleapis.com".equalsIgnoreCase(locationUri.getHost())
        || !expectedPath.equals(locationUri.getPath())) {
      throw new CdnException("module fallback: invalid redirect target");
    }

    long remaining = deadline - System.nanoTime();
    if (remaining <= 0) {
      throw new CdnException("module fallback: timed out before GCS request");
    }

    HttpRequest.Builder gcsRequest =
        HttpRequest.newBuilder(locationUri).timeout(Duration.ofNanos(remaining)).GET();
    if (etag != null && !etag.isEmpty()) {
      gcsRequest.header("If-None-Match", etag);
    }

    final HttpResponse<byte[]> gcsResponse;
    try {
      gcsResponse = client.send(gcsRequest.build(), HttpResponse.BodyHandlers.ofByteArray());
    } catch (IOException e) {
      throw new CdnException("module fallback storage: " + e.getMessage(), e);
    } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
      throw new CdnException("module fallback storage: interrupted", e);
    }

    int gcsStatus = gcsResponse.statusCode();
    if (gcsStatus == 304) {
      throw new NotModifiedException();
    }
    if (gcsStatus != 200) {
      throw new CdnException("module fallback storage: " + gcsStatus);
    }

    FetchedModule module = decrypt(gcsResponse.body());
    return new FetchedModule(module.wasm(), module.logToken(), header(gcsResponse, "ETag"));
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
