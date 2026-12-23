import { describe, expect, it } from 'vitest';
import { ClientModule } from '../proto/confidence/flags/wasm/v1/client_module';
import { Fetcher, type FetcherOptions, moduleUrl, NotModified, NotPublished, TerminalError } from './fetcher';

const KEY = '00'.repeat(31) + '01';
const SECRET = 'secret-1';
const WASM = new Uint8Array([0, 97, 115, 109]);
const DEFAULT_CDN = 'https://confidence-resolver-module-cdn.spotifycdn.com';
const AK_CDN = 'https://confidence-resolver-module-cdn-ak.spotifycdn.com';
const FA_CDN = 'https://confidence-resolver-module-cdn-fa.spotifycdn.com';

const http =
  (status: number): Handler =>
  () =>
    new Response(null, { status });
const hang: Handler = (_, init) =>
  new Promise((_, reject) => {
    init!.signal!.throwIfAborted();
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
  });

async function seal(module: Uint8Array, logToken: string, hex = KEY): Promise<Uint8Array<ArrayBuffer>> {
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

/** The error a promise rejects with; fails the test if it resolves. */
const failure = (p: Promise<unknown>): Promise<Error> =>
  p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e as Error,
  );

type Handler = (url: string, init?: RequestInit) => Response | Promise<Response>;

function server(cdn: Handler[], register: Handler = () => new Response('{}', { status: 200 })) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    if (init?.method === 'POST') return register(url, init);
    const next = cdn.shift();
    if (!next) throw new Error('no more responses');
    return next(url, init);
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

const create = (fetch: typeof globalThis.fetch, extra: Partial<FetcherOptions> = {}) =>
  Fetcher.create({
    clientSecret: SECRET,
    encryptionKey: KEY,
    cdnUrl: 'https://cdn.example/',
    registrationUrl: 'https://register.example',
    fetch,
    ...extra,
  });

const ok = async (etag = '"v1"') =>
  new Response(await seal(WASM, 'log-token'), { status: 200, headers: { ETag: etag } });

describe('Fetcher', () => {
  it('trims trailing slashes without changing internal slashes', async () => {
    const base = 'https://cdn.example/a//b';
    const url = await moduleUrl(base, SECRET);
    expect(url).toMatch(/^https:\/\/cdn\.example\/a\/\/b\/modules\//);
    expect(await moduleUrl(base + '/'.repeat(10_000), SECRET)).toBe(url);
  });

  it('fetches the single-threaded profile from the hashed path and decrypts it', async () => {
    const body = await ok();
    const { fetch, calls } = server([() => body]);
    const module = await (await create(fetch)).fetch();
    expect(module).toEqual({ wasm: WASM, logToken: 'log-token', etag: '"v1"' });
    expect(calls[0]!.url).toBe(await moduleUrl('https://cdn.example', SECRET));
    expect(calls[0]!.url).toMatch(/\/modules\/[0-9a-f]{64}\/openfeature_st_1\.wasm\.enc$/);
  });

  it('sends If-None-Match only for an accepted ETag', async () => {
    const [a, b] = [await ok(), await ok('"v2"')];
    const { fetch, calls } = server([() => a, () => b, () => new Response(null, { status: 304 })]);
    const fetcher = await create(fetch);
    await fetcher.fetch();
    await fetcher.fetch(); // not accepted: unconditional again
    fetcher.accept('"v2"');
    await expect(fetcher.fetch()).rejects.toBeInstanceOf(NotModified);
    const header = (i: number) => (calls[i]!.init?.headers as Record<string, string>)['If-None-Match'];
    expect([header(0), header(1), header(2)]).toEqual([undefined, undefined, '"v2"']);
  });

  it('fails a 304 to an unconditional request, retryably', async () => {
    const { fetch } = server([() => new Response(null, { status: 304 })]);
    const error = await (await create(fetch)).fetch().catch((e: unknown) => e);
    expect(error).not.toBeInstanceOf(NotModified);
    expect(error).not.toBeInstanceOf(TerminalError);
    expect(String(error)).toMatch(/304/);
  });

  it('registers the profile on the first 404 only, without following redirects', async () => {
    const { fetch, calls } = server([http(404), http(404)]);
    const fetcher = await create(fetch, { cdnUrl: `${DEFAULT_CDN}/` });
    await expect(fetcher.fetch()).rejects.toBeInstanceOf(NotPublished);
    await expect(fetcher.fetch()).rejects.toBeInstanceOf(NotPublished);
    const url = await moduleUrl(DEFAULT_CDN, SECRET);
    expect(calls.map(c => c.url)).toEqual([url, 'https://register.example', url]);
    const posts = calls.filter(c => c.init?.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe('https://register.example');
    expect(posts[0]!.init!.redirect).toBe('manual');
    expect(posts[0]!.init!.body).toBe('{"profile":"OPENFEATURE_ST_1"}');
    expect((posts[0]!.init!.headers as Record<string, string>).Authorization).toBe(`ClientSecret ${SECRET}`);
  });

  it('retries a failed registration on the next 404, and never puts the secret in the error', async () => {
    const notFound = () => new Response(null, { status: 404 });
    let status = 500;
    const { fetch, calls } = server([notFound, notFound, notFound], () => new Response(null, { status }));
    const fetcher = await create(fetch);
    const error = await failure(fetcher.fetch());
    expect(error).toBeInstanceOf(NotPublished);
    expect(error.message).toContain('HTTP 500');
    expect(error.message).not.toContain(SECRET);
    status = 200;
    await expect(fetcher.fetch()).rejects.toBeInstanceOf(NotPublished);
    await expect(fetcher.fetch()).rejects.toBeInstanceOf(NotPublished);
    expect(calls.filter(c => c.init?.method === 'POST')).toHaveLength(2);
  });

  it.each([408, 429, 500, 503])('treats HTTP %i as retryable', async status => {
    const { fetch } = server([() => new Response(null, { status })]);
    const error = await (await create(fetch)).fetch().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TerminalError);
  });

  it.each([400, 401, 403])('treats HTTP %i as terminal', async status => {
    const { fetch } = server([() => new Response(null, { status })]);
    await expect((await create(fetch)).fetch()).rejects.toBeInstanceOf(TerminalError);
  });

  it('stops on a fallback artifact sealed with another key', async () => {
    const body = await seal(WASM, 'log-token', '11'.repeat(32));
    const { fetch, calls } = server([http(500), () => new Response(body, { status: 200 })]);
    const error = await failure((await create(fetch, { cdnUrl: undefined })).fetch());
    expect(error).toBeInstanceOf(TerminalError);
    expect(error.message).not.toContain(KEY);
    expect(calls).toHaveLength(2);
  });

  it('rejects an artifact without a log token as terminal', async () => {
    const body = await seal(WASM, '');
    const { fetch } = server([() => new Response(body, { status: 200 })]);
    await expect((await create(fetch)).fetch()).rejects.toBeInstanceOf(TerminalError);
  });

  it('rejects a malformed key without echoing it', async () => {
    const error = await failure(create(server([]).fetch, { encryptionKey: 'not-a-key' }));
    expect(error).toBeInstanceOf(TerminalError);
    expect(error.message).not.toContain('not-a-key');
  });

  it('bounds a request by its timeout', async () => {
    const { fetch } = server([hang]);
    const error = await failure((await create(fetch, { timeoutMs: 10 })).fetch());
    expect(error.name).toBe('TimeoutError');
  });

  it('tries default, ak, then fa with the same path and ETag, without registering a fallback 404', async () => {
    const body = await ok('"v2"');
    const { fetch, calls } = server([http(403), http(404), () => body]);
    const fetcher = await create(fetch, { cdnUrl: undefined });
    fetcher.accept('"v1"');

    await expect(fetcher.fetch()).resolves.toMatchObject({ wasm: WASM, etag: '"v2"' });
    expect(calls.map(c => c.url)).toEqual(
      await Promise.all([DEFAULT_CDN, AK_CDN, FA_CDN].map(cdn => moduleUrl(cdn, SECRET))),
    );
    for (const { init } of calls) {
      expect(init?.method ?? 'GET').toBe('GET');
      expect(init?.headers).toEqual({ 'If-None-Match': '"v1"' });
      expect(init?.redirect).toBe('manual');
    }
  });

  it.each([
    [AK_CDN, FA_CDN],
    [FA_CDN, AK_CDN],
  ])('tries only %s and %s when the first is explicit', async (primary, fallback) => {
    const { fetch, calls } = server([http(503), http(404)]);
    const fetcher = await create(fetch, { cdnUrl: `${primary}/` });
    const error = await failure(fetcher.fetch());
    expect(error).not.toBeInstanceOf(TerminalError);
    expect(error.message).toBe('module CDN: HTTP 404');
    expect(calls.map(c => c.url)).toEqual(await Promise.all([primary, fallback].map(cdn => moduleUrl(cdn, SECRET))));
  });

  it('stops on a conditional 304 from a fallback CDN after a network error', async () => {
    const { fetch, calls } = server([
      () => {
        throw new TypeError('network error');
      },
      http(304),
    ]);
    const fetcher = await create(fetch, { cdnUrl: undefined });
    fetcher.accept('"v1"');

    await expect(fetcher.fetch()).rejects.toBeInstanceOf(NotModified);
    expect(calls).toHaveLength(2);
  });

  it.each([false, true])('never follows a built-in CDN redirect (fallback: %s)', async fallback => {
    const redirect = () => new Response(null, { status: 307, headers: { Location: 'https://other.example/module' } });
    const { fetch, calls } = server(fallback ? [http(500), redirect] : [redirect]);
    const fetcher = await create(fetch, { cdnUrl: undefined });

    await expect(fetcher.fetch()).rejects.toThrow('module CDN: HTTP 307');
    const bases = fallback ? [DEFAULT_CDN, AK_CDN] : [DEFAULT_CDN];
    expect(calls.map(c => c.url)).toEqual(await Promise.all(bases.map(cdn => moduleUrl(cdn, SECRET))));
    expect(calls.every(c => c.init?.redirect === 'manual')).toBe(true);
  });

  it('leaves custom CDN redirects to fetch and does not retry a transient response on another host', async () => {
    const { fetch, calls } = server([http(500)]);
    await expect((await create(fetch)).fetch()).rejects.toThrow('module CDN: HTTP 500');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.redirect).toBeUndefined();
  });

  it('reserves time for the last CDN when the first two attempts hang', async () => {
    const body = await ok();
    const { fetch, calls } = server([hang, hang, () => body]);
    const fetcher = await create(fetch, { cdnUrl: undefined, timeoutMs: 300 });

    await expect(fetcher.fetch()).resolves.toMatchObject({ etag: '"v1"' });
    expect(calls.map(c => c.init?.signal?.aborted)).toEqual([true, true, false]);
  });

  it('honors caller cancellation during a CDN request without invoking fallback', async () => {
    const controller = new AbortController();
    const { fetch, calls } = server([
      (_, init) => {
        controller.abort(new Error('user cancelled'));
        init?.signal?.throwIfAborted();
        return new Response(null, { status: 500 });
      },
    ]);
    const fetcher = await create(fetch, { cdnUrl: undefined });

    await expect(fetcher.fetch(controller.signal)).rejects.toThrow('user cancelled');
    expect(calls).toHaveLength(1);
  });
});
