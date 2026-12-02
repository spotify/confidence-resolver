import { describe, expect, it } from 'vitest';
import { ClientModule } from '../worker/proto/confidence/flags/wasm/v1/client_module';
import { fetchModule, ModuleError, moduleUrl, type ModuleSourceOptions } from './module-source';

const KEY = '00'.repeat(31) + '01';
const SECRET = 'secret-1';

async function seal(module: Uint8Array, logToken: string, hex = KEY): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    'raw',
    Uint8Array.from(hex.match(/../g)!, b => parseInt(b, 16)),
    'AES-GCM',
    false,
    ['encrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, ClientModule.encode({ module, logToken }).finish()),
  );
  return new Uint8Array([...iv, ...ct]);
}

function cdn(responses: (() => Response)[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === 'POST') return new Response('{}', { status: 200 });
    const next = responses.shift();
    if (!next) throw new Error('no more responses');
    return next();
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const options = (fetch: typeof globalThis.fetch, extra: Partial<ModuleSourceOptions> = {}): ModuleSourceOptions => ({
  clientSecret: SECRET,
  encryptionKey: KEY,
  cdnUrl: 'https://cdn.example/',
  registrationUrl: 'https://register.example',
  log: () => {},
  fetch,
  sleep: async () => {},
  ...extra,
});

describe('fetchModule', () => {
  it('fetches the profile from the hashed path and decrypts it', async () => {
    const body = await seal(new Uint8Array([0, 97, 115, 109]), 'jwt');
    const { fetch, calls } = cdn([() => new Response(body, { headers: { ETag: '"e1"' } })]);
    const module = await fetchModule(options(fetch));
    expect(module).toEqual({ wasm: new Uint8Array([0, 97, 115, 109]), logToken: 'jwt', etag: '"e1"' });
    expect(calls[0]!.url).toBe(await moduleUrl('https://cdn.example', SECRET));
    expect(calls[0]!.url).toMatch(/^https:\/\/cdn\.example\/modules\/[0-9a-f]{64}\/openfeature_st_1\.wasm\.enc$/);
  });

  it('registers the profile once on 404 and waits for it', async () => {
    const body = await seal(new Uint8Array([1]), 'jwt');
    const { fetch, calls } = cdn([
      () => new Response('', { status: 404 }),
      () => new Response('', { status: 404 }),
      () => new Response(body, { headers: { ETag: '"e1"' } }),
    ]);
    expect((await fetchModule(options(fetch))).etag).toBe('"e1"');
    const posts = calls.filter(c => c.init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe('https://register.example');
    expect(posts[0]!.init!.body).toBe('{"profile":"OPENFEATURE_ST_1"}');
    expect((posts[0]!.init!.headers as Record<string, string>).Authorization).toBe(`ClientSecret ${SECRET}`);
  });

  it('gives up when the module is not published in time', async () => {
    const { fetch } = cdn([() => new Response('', { status: 404 })]);
    await expect(fetchModule(options(fetch, { publishWaitMs: 0 }))).rejects.toThrow(/not published|was published/);
  });

  it('names the encryption key when decryption fails', async () => {
    const body = await seal(new Uint8Array([1]), 'jwt', '11'.repeat(32));
    const { fetch } = cdn([() => new Response(body, { headers: { ETag: '"e1"' } })]);
    await expect(fetchModule(options(fetch))).rejects.toThrow(/CONFIDENCE_CLIENT_ENCRYPTION_KEY/);
  });

  it('rejects a malformed key without echoing it', async () => {
    const { fetch } = cdn([]);
    const error = await fetchModule(options(fetch, { encryptionKey: 'not-hex-secret' })).catch(e => e);
    expect(error).toBeInstanceOf(ModuleError);
    expect(error.message).not.toContain('not-hex-secret');
  });

  it('fails on other HTTP errors', async () => {
    const { fetch } = cdn([() => new Response('', { status: 500 })]);
    await expect(fetchModule(options(fetch))).rejects.toThrow('module CDN: HTTP 500');
  });
});
