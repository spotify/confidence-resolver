// Fetches a credential's flag module from the Confidence module CDN, as the Go and Java fetchers:
// `{base}/modules/{sha256(secret)}/openfeature_st_1.wasm.enc`, AES-256-GCM `nonce(12) || ct || tag(16)`
// around a ClientModule. A 404 registers the profile (once) and reports the module as not published
// yet. Key parsing, the URL and decryption follow confidence-cloudflare-resolver/deploy/module-source.ts.
//
// The module embeds the client secret. Neither the secret, the key nor the log token appears in an
// error message.

import { ClientModule } from '../proto/confidence/flags/wasm/v1/client_module';

export const DEFAULT_CDN_URL = 'https://confidence-resolver-module-cdn.spotifycdn.com';
export const DEFAULT_FALLBACK_BASE_URL = 'https://resolver.confidence.dev';
export const DEFAULT_REGISTRATION_URL = 'https://resolver.confidence.dev/v1/profile:register';
export const PROFILE = 'OPENFEATURE_ST_1';

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;
const REGISTRATION_TIMEOUT_MS = 10_000;

export interface Module {
  /** The wasm. It embeds the client secret: never log it. */
  wasm: Uint8Array;
  /** Bearer token for flag-log ingestion. Never log it. */
  logToken: string;
  etag: string;
}

/** The module is unchanged since the last accepted ETag. */
export class NotModified extends Error {
  override name = 'NotModified';
  constructor() {
    super('module not modified');
  }
}

/** No module is published for this credential (yet). Retryable. */
export class NotPublished extends Error {
  override name = 'NotPublished';
  constructor(detail?: string) {
    super(`no ${PROFILE} module published for this credential${detail ? ` (${detail})` : ''}`);
  }
}

/** A failure retrying won't fix: a rejected credential, or an artifact that doesn't decrypt. */
export class TerminalError extends Error {
  override name = 'TerminalError';
}

export interface FetcherOptions {
  clientSecret: string;
  /** 64 hex characters. */
  encryptionKey: string;
  cdnUrl?: string;
  registrationUrl?: string;
  fetch?: typeof fetch;
  /** Bounds each CDN request, body included. Default 30 s. */
  timeoutMs?: number;
}

/** Parses the hex AES-256 key. The error never includes the key. */
export async function importModuleKey(hex: string): Promise<CryptoKey> {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new TerminalError('encryption key must be 64 hexadecimal characters');
  const raw = Uint8Array.from(hex.match(/../g)!, b => parseInt(b, 16));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
}

export async function modulePath(clientSecret: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(clientSecret)));
  const hash = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
  return `/modules/${hash}/${PROFILE.toLowerCase()}.wasm.enc`;
}

function trimTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end--;
  return url.slice(0, end);
}

export async function moduleUrl(cdnUrl: string, clientSecret: string): Promise<string> {
  return `${trimTrailingSlashes(cdnUrl)}${await modulePath(clientSecret)}`;
}

/** Polls one credential's module, with ETags for conditional requests. */
export class Fetcher {
  private etag = '';
  private registered = false;
  private readonly doFetch: typeof fetch;

  private constructor(
    private readonly options: FetcherOptions,
    private readonly key: CryptoKey,
    private readonly url: string,
    private readonly fallbackUrl?: string,
    private readonly path?: string,
  ) {
    this.doFetch = options.fetch ?? ((...args) => fetch(...args));
  }

  /** Throws TerminalError if the encryption key is malformed. */
  static async create(options: FetcherOptions): Promise<Fetcher> {
    const key = await importModuleKey(options.encryptionKey);
    const base = trimTrailingSlashes(options.cdnUrl ?? DEFAULT_CDN_URL);
    const isDefaultCdn = !options.cdnUrl || base === DEFAULT_CDN_URL;
    const path = await modulePath(options.clientSecret);
    const url = `${base}${path}`;
    const fallbackUrl = isDefaultCdn ? `${DEFAULT_FALLBACK_BASE_URL}${path}` : undefined;
    return new Fetcher(options, key, url, fallbackUrl, path);
  }

  /**
   * Downloads and decrypts the module. Throws NotModified if it matches the last accepted ETag,
   * NotPublished on 404, TerminalError for failures retrying won't fix, and other errors
   * (network, timeout, 408/429/5xx) for retryable ones. Call `accept` once the module is installed,
   * so a module that fails to install is fetched again.
   */
  async fetch(signal?: AbortSignal): Promise<Module> {
    if (signal?.aborted) {
      throw signal.reason ?? new Error('fetch aborted');
    }
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    const overallTimeout = AbortSignal.timeout(timeoutMs);
    const overallSignal = signal ? AbortSignal.any([signal, overallTimeout]) : overallTimeout;

    const primaryTimeoutMs = this.fallbackUrl ? Math.max(1, Math.floor(timeoutMs / 2)) : timeoutMs;
    const primaryTimeout = AbortSignal.timeout(primaryTimeoutMs);
    const primarySignal = AbortSignal.any([overallSignal, primaryTimeout]);

    try {
      return await this.fetchPrimary(primarySignal, signal);
    } catch (err) {
      if (
        err instanceof NotModified ||
        err instanceof NotPublished ||
        err instanceof TerminalError ||
        !this.fallbackUrl ||
        signal?.aborted ||
        overallTimeout.aborted
      ) {
        throw err;
      }
      return await this.fetchFallback(overallSignal);
    }
  }

  private async fetchPrimary(bounded: AbortSignal, signal?: AbortSignal): Promise<Module> {
    const headers: Record<string, string> = this.etag ? { 'If-None-Match': this.etag } : {};
    const response = await this.doFetch(this.url, { headers, signal: bounded });
    if (response.status === 404) {
      await response.body?.cancel(); // Release the CDN connection before registering.
      throw await this.onMissing(signal);
    }
    if (response.status === 304) {
      await response.body?.cancel();
      // Without an If-None-Match there is nothing it can mean; retry like any failed fetch.
      if (!this.etag) throw new Error('module CDN: HTTP 304 to an unconditional request');
      throw new NotModified();
    }
    if (response.status === 408 || response.status === 429 || response.status >= 500) {
      await response.body?.cancel();
      throw new Error(`module CDN: HTTP ${response.status}`);
    }
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new TerminalError(`module CDN: HTTP ${response.status}`);
    }
    const body = new Uint8Array(await response.arrayBuffer());
    const module = await this.decrypt(body);
    return { ...module, etag: response.headers.get('ETag') ?? '' };
  }

  private async fetchFallback(signal: AbortSignal): Promise<Module> {
    const headers: Record<string, string> = this.etag ? { 'If-None-Match': this.etag } : {};
    let response: Response;
    try {
      response = await this.doFetch(this.fallbackUrl!, { headers, signal, redirect: 'manual' });
    } catch (err) {
      throw new Error(`module fallback route: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (response.status !== 307) {
      await response.body?.cancel();
      throw new Error(`module fallback route: HTTP ${response.status}`);
    }

    const location = response.headers.get('Location');
    if (!location) {
      await response.body?.cancel();
      throw new Error('module fallback: missing Location header');
    }

    let parsed: URL;
    try {
      parsed = new URL(location);
    } catch {
      await response.body?.cancel();
      throw new Error('module fallback: invalid redirect location');
    }

    const expectedPath = `/confidence-per-client-modules${this.path}`;
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname !== 'storage.googleapis.com' ||
      parsed.pathname !== expectedPath
    ) {
      await response.body?.cancel();
      throw new Error('module fallback: invalid redirect target');
    }

    let gcsResponse: Response;
    try {
      gcsResponse = await this.doFetch(location, { headers, signal });
    } catch (err) {
      throw new Error(`module fallback storage: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (gcsResponse.status === 304) {
      await gcsResponse.body?.cancel();
      if (!this.etag) throw new Error('module CDN: HTTP 304 to an unconditional request');
      throw new NotModified();
    }
    if (gcsResponse.status !== 200) {
      await gcsResponse.body?.cancel();
      throw new Error(`module fallback storage: HTTP ${gcsResponse.status}`);
    }

    const body = new Uint8Array(await gcsResponse.arrayBuffer());
    const module = await this.decrypt(body);
    const etag = gcsResponse.headers.get('ETag') ?? '';
    return { ...module, etag };
  }

  /** Records `etag` as installed. Later fetches are conditional on it. */
  accept(etag: string): void {
    this.etag = etag;
  }

  private async onMissing(signal?: AbortSignal): Promise<Error> {
    if (this.registered) return new NotPublished();
    try {
      await this.register(signal);
    } catch (error) {
      signal?.throwIfAborted();
      return new NotPublished((error as Error).message);
    }
    this.registered = true;
    return new NotPublished('registered the profile');
  }

  private async register(signal?: AbortSignal): Promise<void> {
    const timeout = AbortSignal.timeout(REGISTRATION_TIMEOUT_MS);
    let response: Response;
    try {
      response = await this.doFetch(this.options.registrationUrl ?? DEFAULT_REGISTRATION_URL, {
        method: 'POST',
        // The request carries the client secret: never follow it anywhere else.
        redirect: 'manual',
        headers: { Authorization: `ClientSecret ${this.options.clientSecret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: PROFILE }),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      throw new Error(timeout.aborted ? 'module registration request timed out' : 'module registration request failed');
    }
    await response.body?.cancel();
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`module registration: HTTP ${response.status}`);
    }
  }

  private async decrypt(body: Uint8Array): Promise<Omit<Module, 'etag'>> {
    if (body.length < 12 + 16) throw new TerminalError('module artifact too short');
    let plain: Uint8Array;
    try {
      plain = new Uint8Array(
        await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: body.subarray(0, 12) as Uint8Array<ArrayBuffer> },
          this.key,
          body.subarray(12) as Uint8Array<ArrayBuffer>,
        ),
      );
    } catch {
      throw new TerminalError('module artifact failed to decrypt (wrong encryption key?)');
    }
    let decoded: ClientModule;
    try {
      decoded = ClientModule.decode(plain);
    } catch {
      throw new TerminalError('module artifact failed to decode');
    }
    if (decoded.module.length === 0 || decoded.logToken === '') {
      throw new TerminalError('module artifact is missing its module or log token');
    }
    return { wasm: decoded.module, logToken: decoded.logToken };
  }
}
