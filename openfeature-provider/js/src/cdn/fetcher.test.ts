import { describe, expect, it } from 'vitest';
import { ClientModule } from '../proto/confidence/flags/wasm/v1/client_module';
import { Fetcher, type FetcherOptions, moduleUrl, NotModified, NotPublished, TerminalError } from './fetcher';

const KEY = '00'.repeat(31) + '01';
const SECRET = 'secret-1';
const WASM = new Uint8Array([0, 97, 115, 109]);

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

function requestUrl(input: string | URL | Request): URL {
  return new URL(input instanceof Request ? input.url : input);
}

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
    const notFound = () => new Response(null, { status: 404 });
    const { fetch, calls } = server([notFound, notFound]);
    const fetcher = await create(fetch);
    await expect(fetcher.fetch()).rejects.toBeInstanceOf(NotPublished);
    await expect(fetcher.fetch()).rejects.toBeInstanceOf(NotPublished);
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

  it('rejects an artifact sealed with another key as terminal', async () => {
    const body = await seal(WASM, 'log-token', '11'.repeat(32));
    const { fetch } = server([() => new Response(body, { status: 200 })]);
    const error = await failure((await create(fetch)).fetch());
    expect(error).toBeInstanceOf(TerminalError);
    expect(error.message).not.toContain(KEY);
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
    const hang: Handler = (_, init) =>
      new Promise((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)));
    const { fetch } = server([hang]);
    const error = await failure((await create(fetch, { timeoutMs: 10 })).fetch());
    expect(error.name).toBe('TimeoutError');
  });

  it('falls back on primary 500, follows 307 redirect to GCS, and decrypts module', async () => {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SECRET)));
    const hash = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    const expectedPath = `/confidence-per-client-modules/modules/${hash}/openfeature_st_1.wasm.enc`;
    const gcsUrl = `https://storage.googleapis.com${expectedPath}?sig=123`;

    const calls: string[] = [];
    const mockFetch = async (url: string | URL | Request) => {
      const { href, hostname, pathname } = requestUrl(url);
      calls.push(href);
      if (hostname === 'confidence-resolver-module-cdn.spotifycdn.com') {
        return new Response(null, { status: 500 });
      }
      if (hostname === 'resolver.confidence.dev' && pathname.startsWith('/modules/')) {
        return new Response(null, { status: 307, headers: { Location: gcsUrl } });
      }
      if (hostname === 'storage.googleapis.com') {
        return new Response(await seal(WASM, 'log-token-fallback'), {
          status: 200,
          headers: { ETag: '"v-fallback"' },
        });
      }
      return new Response(null, { status: 404 });
    };

    const fetcher = await Fetcher.create({
      clientSecret: SECRET,
      encryptionKey: KEY,
      fetch: mockFetch as unknown as typeof fetch,
    });

    const module = await fetcher.fetch();
    expect(module.logToken).toBe('log-token-fallback');
    expect(module.etag).toBe('"v-fallback"');
    expect(calls.length).toBe(3);
  });

  it('handles 304 on fallback GCS request', async () => {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SECRET)));
    const hash = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    const expectedPath = `/confidence-per-client-modules/modules/${hash}/openfeature_st_1.wasm.enc`;
    const gcsUrl = `https://storage.googleapis.com${expectedPath}?sig=123`;

    const mockFetch = async (url: string | URL | Request) => {
      const { hostname, pathname } = requestUrl(url);
      if (hostname === 'confidence-resolver-module-cdn.spotifycdn.com') {
        return new Response(null, { status: 503 });
      }
      if (hostname === 'resolver.confidence.dev' && pathname.startsWith('/modules/')) {
        return new Response(null, { status: 307, headers: { Location: gcsUrl } });
      }
      if (hostname === 'storage.googleapis.com') {
        return new Response(null, { status: 304 });
      }
      return new Response(null, { status: 404 });
    };

    const fetcher = await Fetcher.create({
      clientSecret: SECRET,
      encryptionKey: KEY,
      fetch: mockFetch as unknown as typeof fetch,
    });
    fetcher.accept('"v1"');

    await expect(fetcher.fetch()).rejects.toBeInstanceOf(NotModified);
  });

  it('rejects invalid redirect target in fallback', async () => {
    const mockFetch = async (url: string | URL | Request) => {
      const { hostname, pathname } = requestUrl(url);
      if (hostname === 'confidence-resolver-module-cdn.spotifycdn.com') {
        return new Response(null, { status: 502 });
      }
      if (hostname === 'resolver.confidence.dev' && pathname.startsWith('/modules/')) {
        return new Response(null, { status: 307, headers: { Location: 'https://evil.com/malicious' } });
      }
      return new Response(null, { status: 404 });
    };

    const fetcher = await Fetcher.create({
      clientSecret: SECRET,
      encryptionKey: KEY,
      fetch: mockFetch as unknown as typeof fetch,
    });

    await expect(fetcher.fetch()).rejects.toThrow('invalid redirect target');
  });

  it('does not invoke fallback when custom cdnUrl is configured', async () => {
    let fallbackCalled = false;
    const mockFetch = async (url: string | URL | Request) => {
      const { hostname, pathname } = requestUrl(url);
      if (hostname === 'resolver.confidence.dev' && pathname.startsWith('/modules/')) {
        fallbackCalled = true;
      }
      return new Response(null, { status: 500 });
    };

    const fetcher = await Fetcher.create({
      clientSecret: SECRET,
      encryptionKey: KEY,
      cdnUrl: 'https://custom-cdn.example.com',
      fetch: mockFetch as unknown as typeof fetch,
    });

    await expect(fetcher.fetch()).rejects.toThrow('module CDN: HTTP 500');
    expect(fallbackCalled).toBe(false);
  });

  it('falls back when primary hangs and times out', async () => {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(SECRET)));
    const hash = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('');
    const expectedPath = `/confidence-per-client-modules/modules/${hash}/openfeature_st_1.wasm.enc`;
    const sealed = await seal(new Uint8Array([1, 2, 3]), 'jwt-js-timeout');
    let fallbackRouteCalled = false;
    let gcsCalled = false;

    const mockFetch = async (url: string | URL | Request, init?: RequestInit) => {
      const { hostname, pathname } = requestUrl(url);
      if (hostname === 'confidence-resolver-module-cdn.spotifycdn.com') {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        });
      }
      if (hostname === 'resolver.confidence.dev' && pathname.startsWith('/modules/')) {
        fallbackRouteCalled = true;
        return new Response(null, {
          status: 307,
          headers: {
            Location: `https://storage.googleapis.com${expectedPath}?sig=1`,
          },
        });
      }
      if (hostname === 'storage.googleapis.com') {
        gcsCalled = true;
        return new Response(sealed, {
          status: 200,
          headers: { ETag: '"v-timeout"' },
        });
      }
      return new Response(null, { status: 404 });
    };

    const fetcher = await Fetcher.create({
      clientSecret: SECRET,
      encryptionKey: KEY,
      timeoutMs: 100,
      fetch: mockFetch as unknown as typeof fetch,
    });

    const module = await fetcher.fetch();
    expect(module.logToken).toBe('jwt-js-timeout');
    expect(module.etag).toBe('"v-timeout"');
    expect(fallbackRouteCalled).toBe(true);
    expect(gcsCalled).toBe(true);
  });

  it('honors caller cancellation without invoking fallback', async () => {
    let fallbackCalled = false;
    const controller = new AbortController();

    const mockFetch = async (url: string | URL | Request) => {
      const { hostname, pathname } = requestUrl(url);
      if (hostname === 'resolver.confidence.dev' && pathname.startsWith('/modules/')) {
        fallbackCalled = true;
      }
      return new Response(null, { status: 500 });
    };

    const fetcher = await Fetcher.create({
      clientSecret: SECRET,
      encryptionKey: KEY,
      fetch: mockFetch as unknown as typeof fetch,
    });

    controller.abort(new Error('user cancelled'));
    await expect(fetcher.fetch(controller.signal)).rejects.toThrow('user cancelled');
    expect(fallbackCalled).toBe(false);
  });
});
