// Fetches a credential's flag module from the Confidence module CDN, as the Go and Java fetchers
// do: `{base}/modules/{sha256(secret)}/{profile}.wasm.enc`, AES-256-GCM `nonce(12) || ct || tag(16)`
// around a ClientModule. A credential's first fetch finds nothing until the profile is
// registered, so a 404 registers it and waits for the module to be published.

import { ClientModule } from '../worker/proto/confidence/flags/wasm/v1/client_module';

export const DEFAULT_CDN_URL = 'https://confidence-resolver-module-cdn.spotifycdn.com';
export const DEFAULT_REGISTRATION_URL = 'https://resolver.confidence.dev/v1/profile:register';
export const PROFILE = 'OPENFEATURE_ST_1';

export interface Module {
  /** The wasm. It embeds the client secret: never log it. */
  wasm: Uint8Array;
  /** Bare JWT for flag-log ingestion. Never log it. */
  logToken: string;
  etag: string;
}

export interface ModuleSourceOptions {
  clientSecret: string;
  /** 64 hex characters. */
  encryptionKey: string;
  cdnUrl?: string;
  registrationUrl?: string;
  /** How long to wait for a module that isn't published yet. Default 5 min. */
  publishWaitMs?: number;
  pollMs?: number;
  log(message: string): void;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

export class ModuleError extends Error {
  override name = 'ModuleError';
}

/** Parses the hex AES-256 key. The error never includes the key. */
export async function importModuleKey(hex: string): Promise<CryptoKey> {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new ModuleError('CONFIDENCE_CLIENT_ENCRYPTION_KEY must be 64 hexadecimal characters');
  }
  const raw = Uint8Array.from(hex.match(/../g)!, b => parseInt(b, 16));
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
}

export async function moduleUrl(cdnUrl: string, clientSecret: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(clientSecret)));
  const hash = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
  return `${cdnUrl.replace(/\/+$/, '')}/modules/${hash}/${PROFILE.toLowerCase()}.wasm.enc`;
}

export async function fetchModule(options: ModuleSourceOptions): Promise<Module> {
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
  const key = await importModuleKey(options.encryptionKey);
  const url = await moduleUrl(options.cdnUrl ?? DEFAULT_CDN_URL, options.clientSecret);
  const deadline = Date.now() + (options.publishWaitMs ?? 5 * 60_000);
  let registered = false;
  for (;;) {
    const response = await doFetch(url);
    if (response.ok) {
      const etag = response.headers.get('ETag');
      if (!etag) throw new ModuleError('module CDN response has no ETag');
      return { ...(await decrypt(key, new Uint8Array(await response.arrayBuffer()))), etag };
    }
    await response.body?.cancel();
    if (response.status !== 404) throw new ModuleError(`module CDN: HTTP ${response.status}`);
    if (!registered) {
      await register(doFetch, options);
      registered = true;
      options.log(`No ${PROFILE} module is published for this credential yet; registered it, waiting...`);
    }
    if (Date.now() >= deadline) {
      throw new ModuleError(`no ${PROFILE} module was published for this credential in time; run again later`);
    }
    await sleep(options.pollMs ?? 10_000);
  }
}

async function register(doFetch: typeof fetch, options: ModuleSourceOptions): Promise<void> {
  const response = await doFetch(options.registrationUrl ?? DEFAULT_REGISTRATION_URL, {
    method: 'POST',
    redirect: 'manual',
    headers: { Authorization: `ClientSecret ${options.clientSecret}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ profile: PROFILE }),
  });
  await response.body?.cancel();
  if (response.status === 401 || response.status === 403) {
    throw new ModuleError(`module registration: HTTP ${response.status} (is CONFIDENCE_CLIENT_SECRET right?)`);
  }
  if (!response.ok) throw new ModuleError(`module registration: HTTP ${response.status}`);
}

async function decrypt(key: CryptoKey, body: Uint8Array): Promise<Omit<Module, 'etag'>> {
  if (body.length < 12 + 16) throw new ModuleError('module artifact too short');
  let plain: Uint8Array;
  try {
    plain = new Uint8Array(
      await crypto.subtle.decrypt({ name: 'AES-GCM', iv: body.subarray(0, 12) }, key, body.subarray(12)),
    );
  } catch {
    throw new ModuleError('module artifact failed to decrypt (is CONFIDENCE_CLIENT_ENCRYPTION_KEY right?)');
  }
  const decoded = ClientModule.decode(plain);
  if (decoded.module.length === 0 || decoded.logToken === '') {
    throw new ModuleError('module artifact is missing its module or log token');
  }
  return { wasm: decoded.module, logToken: decoded.logToken };
}
