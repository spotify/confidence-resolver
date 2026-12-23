// Fetches a credential's flag module from the Confidence module CDN, as the Go and Java fetchers:
// `{base}/modules/{sha256(secret)}/openfeature_st_1.wasm.enc`, AES-256-GCM `nonce(12) || ct || tag(16)`
// around a ClientModule. A primary CDN 404 registers the profile (once) and reports the module as not published
// yet. Key parsing, the URL and decryption follow confidence-cloudflare-resolver/deploy/module-source.ts.
//
// The module embeds the client secret. Neither the secret, the key nor the log token appears in an
// error message.

import { ClientModule } from '../proto/confidence/flags/wasm/v1/client_module';

export const DEFAULT_CDN_URL = 'https://confidence-resolver-module-cdn.spotifycdn.com';
export const DEFAULT_REGISTRATION_URL = 'https://resolver.confidence.dev/v1/profile:register';
const AK_CDN_URL = 'https://confidence-resolver-module-cdn-ak.spotifycdn.com';
const FA_CDN_URL = 'https://confidence-resolver-module-cdn-fa.spotifycdn.com';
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
  /** Total deadline for CDN requests, bodies included. Default 30 s. */
  timeoutMs?: number;
}

/** Parses the hex AES-256 key. The error never includes the key. */
export async function importModuleKey(hex: string): Promise<CryptoKey> {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new TerminalError('encryption key must be 64 hexadecimal characters');
  const raw = Uint8Array.from(hex.match(/../g)!, b => parseInt(b, 16));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
}

async function modulePath(clientSecret: string): Promise<string> {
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
    private readonly urls: string[],
  ) {
    this.doFetch = options.fetch ?? ((...args) => fetch(...args));
  }

  /** Throws TerminalError if the encryption key is malformed. */
  static async create(options: FetcherOptions): Promise<Fetcher> {
    const key = await importModuleKey(options.encryptionKey);
    const base = trimTrailingSlashes(options.cdnUrl ?? DEFAULT_CDN_URL);
    const backups =
      base === DEFAULT_CDN_URL
        ? [AK_CDN_URL, FA_CDN_URL]
        : base === AK_CDN_URL
          ? [FA_CDN_URL]
          : base === FA_CDN_URL
            ? [AK_CDN_URL]
            : [];
    const path = await modulePath(options.clientSecret);
    return new Fetcher(
      options,
      key,
      [base, ...backups].map(cdn => `${cdn}${path}`),
    );
  }

  /**
   * Downloads and decrypts the module. Throws NotModified if it matches the last accepted ETag,
   * NotPublished on primary 404, TerminalError for failures retrying won't fix, and other errors
   * for retryable ones. Call `accept` once the module is installed,
   * so a module that fails to install is fetched again.
   */
  async fetch(signal?: AbortSignal): Promise<Module> {
    signal?.throwIfAborted();
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    const deadline = performance.now() + timeoutMs;
    const overallTimeout = AbortSignal.timeout(timeoutMs);
    const overallSignal = signal ? AbortSignal.any([signal, overallTimeout]) : overallTimeout;
    const headers: Record<string, string> = this.etag ? { 'If-None-Match': this.etag } : {};
    const knownCdn = this.urls.length > 1;

    for (let index = 0; ; index++) {
      const attemptsLeft = this.urls.length - index;
      const remainingMs = deadline - performance.now();
      const bounded =
        attemptsLeft === 1
          ? overallSignal
          : AbortSignal.any([overallSignal, AbortSignal.timeout(Math.max(1, Math.floor(remainingMs / attemptsLeft)))]);

      try {
        const response = await this.doFetch(this.urls[index]!, {
          headers,
          signal: bounded,
          redirect: knownCdn ? 'manual' : undefined,
        });
        if (response.status === 200) {
          const body = new Uint8Array(await response.arrayBuffer());
          const module = await this.decrypt(body);
          return { ...module, etag: response.headers.get('ETag') ?? '' };
        }
        await response.body?.cancel();
        const { status } = response;
        if (status === 404 && index === 0) throw await this.onMissing(overallSignal);
        if (status === 304) {
          if (!headers['If-None-Match']) throw new Error('module CDN: HTTP 304 to an unconditional request');
          throw new NotModified();
        }
        if (status === 404 || (knownCdn && status === 403) || status === 408 || status === 429 || status >= 500) {
          throw new Error(`module CDN: HTTP ${status}`);
        }
        throw new TerminalError(`module CDN: HTTP ${status}`);
      } catch (error) {
        if (
          attemptsLeft === 1 ||
          overallSignal.aborted ||
          performance.now() >= deadline ||
          error instanceof NotModified ||
          error instanceof NotPublished ||
          error instanceof TerminalError
        ) {
          throw error;
        }
      }
    }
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
