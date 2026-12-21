import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { dedupeFilter } from '../host/filter';
import { Resolver } from '../host/resolver';
import { LogFlusher } from '../logs/flusher';
import { KvMaterializationStore } from '../materialization/kv-store';
import { WriteFlagLogsRequest } from '../proto/confidence/flags/wasm/v1/api';
import { FakeKv } from '../testutil/fake-kv';
import { createApp } from './app';
import { decryptToken, encryptToken, importTokenKey } from './token';

const compile = (bytes: Uint8Array) =>
  new (WebAssembly.Module as unknown as new (bytes: Uint8Array) => WebAssembly.Module)(bytes);
const testdata = new URL('../../../openfeature-provider/testdata/modules/', import.meta.url);
const basicModule = compile(readFileSync(new URL('basic-st.wasm', testdata)));
const intakeModule = compile(readFileSync(new URL('intake-st.wasm', testdata)));
const filterModule = compile(readFileSync(new URL('../assets/dedupe-filter.wasm', import.meta.url)));

class FailingWarmResolver extends Resolver {
  override warm(): void {
    throw new Error('module trapped');
  }
}

const KEY = btoa(String.fromCharCode(...new Uint8Array(16).map((_, i) => i + 1)));

async function newApp(
  options: { module?: WebAssembly.Module; forceApply?: boolean; kv?: FakeKv; failWarm?: boolean } = {},
) {
  const failures: unknown[] = [];
  const logs: Uint8Array[] = [];
  const resolver = new (options.failWarm ? FailingWarmResolver : Resolver)({
    module: options.module ?? basicModule,
    applyFilter: dedupeFilter(filterModule, 8),
    schemaFilter: dedupeFilter(filterModule, 2),
    writeLogs: b => void logs.push(b),
    reportFailure: e => failures.push(e),
    onPoison: e => failures.push(e),
  });
  const flusher = new LogFlusher({
    flush: waitUntil => resolver.flushLogs({ waitUntil }),
    reportFailure: e => failures.push(e),
    sleep: () => new Promise(() => {}), // checks never fire in these tests
  });
  const tokenKey = await importTokenKey(KEY);
  const kv = options.kv;
  const handler = createApp({
    resolver,
    flusher,
    tokenKey,
    forceApply: options.forceApply ?? true,
    allowedOrigin: 'https://app.example',
    etag: '"etag-1"',
    version: '1.2.3',
    store: ctx =>
      kv
        ? new KvMaterializationStore({
            kv: kv.asNamespace(),
            waitUntil: p => ctx.waitUntil(p),
            reportFailure: e => failures.push(e),
          })
        : undefined,
    reportFailure: e => failures.push(e),
  });
  const held: Promise<unknown>[] = [];
  const call = (method: string, path: string, body?: unknown) =>
    handler(
      new Request(`https://resolver.example${path}`, {
        method,
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      }),
      { waitUntil: p => held.push(p) },
    );
  return { call, failures, held, tokenKey, resolver, logs };
}

const resolveBody = (flag: string, unit = 'u1', extra: object = {}) => ({
  flags: [flag],
  clientSecret: 'test-secret',
  evaluationContext: { targeting_key: unit },
  ...extra,
});

describe('app', () => {
  it('resolves flags as proto3 JSON', async () => {
    const { call } = await newApp();
    const res = await call('POST', '/v1/flags:resolve', resolveBody('flags/plain'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    expect(body.resolvedFlags).toHaveLength(1);
    expect(body.resolvedFlags[0]).toMatchObject({
      flag: 'flags/plain',
      variant: 'flags/plain/variants/on',
      reason: 'RESOLVE_REASON_MATCH',
      value: { enabled: true, message: 'hello', count: 42, ratio: 0.5, nested: { label: 'inner' } },
    });
    expect(typeof body.resolveId).toBe('string');
  });

  it('accepts snake_case field names', async () => {
    const { call } = await newApp();
    const res = await call('POST', '/v1/flags:resolve', {
      flags: ['flags/plain'],
      client_secret: 'test-secret',
      evaluation_context: { targeting_key: 'u1' },
    });
    expect(((await res.json()) as any).resolvedFlags[0].variant).toBe('flags/plain/variants/on');
  });

  it('sets CORS headers on every response, and answers preflight', async () => {
    const { call } = await newApp();
    for (const res of [
      await call('OPTIONS', '/v1/flags:resolve'),
      await call('POST', '/v1/flags:resolve', resolveBody('flags/plain')),
      await call('GET', '/nope'),
    ]) {
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('https://app.example');
      expect(res.headers.get('Access-Control-Allow-Methods')).toBe('POST, GET, OPTIONS');
      expect(res.headers.get('Access-Control-Allow-Headers')).toBe('*');
    }
    expect((await call('OPTIONS', '/v1/flags:resolve')).status).toBe(200);
  });

  it('serves the module etag and version, warming the module', async () => {
    const { call } = await newApp();
    const res = await call('GET', '/v1/state:etag');
    const body = (await res.json()) as { etag: string; version: string; memoryBytes: number };
    expect(body).toMatchObject({ etag: '"etag-1"', version: '1.2.3' });
    expect(body.memoryBytes).toBeGreaterThan(0);
  });

  it('answers the etag with 500 when the module fails to warm', async () => {
    const { call, failures } = await newApp({ failWarm: true });
    const res = await call('GET', '/v1/state:etag');
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).toMatch(/^internal error \[[0-9a-f]{8}\]$/);
    expect(body).not.toContain('trapped');
    expect(failures).toHaveLength(1);
    expect(String(failures[0])).toContain(`${body}: module trapped`);
  });

  it('accepts telemetry uploads and 404s anything else', async () => {
    const { call } = await newApp();
    expect((await call('POST', '/v1/telemetry:upload', '{}')).status).toBe(200);
    expect((await call('POST', '/v1/events:publish', '{}')).status).toBe(404);
    expect((await call('GET', '/v1/flags:resolve')).status).toBe(404);
  });

  it('rejects a malformed body with 400', async () => {
    const { call } = await newApp();
    const res = await call('POST', '/v1/flags:resolve', '{not json');
    expect(res.status).toBe(400);
    expect(await res.text()).toMatch(/^Invalid request payload/);
  });

  it('rejects an unknown client secret with 401', async () => {
    const { call } = await newApp();
    const res = await call('POST', '/v1/flags:resolve', { ...resolveBody('flags/plain'), clientSecret: 'nope' });
    expect(res.status).toBe(401);
  });

  it('tracks events for remote SDKs, delivered with the flag logs', async () => {
    const { call, resolver, logs } = await newApp();
    const res = await call('POST', '/v1/events:track', {
      clientSecret: 'test-secret',
      context: { targeting_key: 'user-1', email: 'user@example.com' },
      events: [
        { eventName: 'purchased', value: 9.99, data: { sku: 'abc' } },
        { eventName: 'seen-page', value: 0 },
      ],
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({});
    resolver.flushLogs({ waitUntil: () => {} });
    const records = logs.flatMap(b => WriteFlagLogsRequest.decode(b).trackedEvents);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      context: { targeting_key: 'user-1', email: 'user@example.com' },
      events: [
        { eventDefinition: 'eventDefinitions/purchased', payload: { value: 9.99, sku: 'abc' } },
        { eventDefinition: 'eventDefinitions/seen-page', payload: { value: 0 } },
      ],
    });
  });

  it('rejects a track request with an unknown client secret with 401', async () => {
    const { call } = await newApp();
    const res = await call('POST', '/v1/events:track', {
      clientSecret: 'nope',
      events: [{ eventName: 'purchased' }],
    });
    expect(res.status).toBe(401);
  });

  it('rejects a non-array events field with 400, not a silent no-op', async () => {
    const { call, resolver, logs } = await newApp();
    // fromJSON would coerce this to an empty events list, which the module treats as success.
    const res = await call('POST', '/v1/events:track', {
      clientSecret: 'test-secret',
      events: { eventName: 'purchased' },
    });
    expect(res.status).toBe(400);
    // A null body and a null event are the same wrong shape, answered the same way.
    const nullBody = await call('POST', '/v1/events:track', 'null');
    expect(nullBody.status).toBe(400);
    const nullEvent = await call('POST', '/v1/events:track', {
      clientSecret: 'test-secret',
      events: [null],
    });
    expect(nullEvent.status).toBe(400);
    resolver.flushLogs({ waitUntil: () => {} });
    expect(logs).toHaveLength(0);
  });

  it('answers 400 for an invalid event and 413 for an oversized request', async () => {
    const { call } = await newApp();
    const emptyName = await call('POST', '/v1/events:track', {
      clientSecret: 'test-secret',
      events: [{ eventName: '' }],
    });
    expect(emptyName.status).toBe(400);
    expect(await emptyName.text()).toMatch(/status 1/);

    // 100 KiB of event name: past the module's 64 KiB request limit, answered with 413.
    const oversized = await call('POST', '/v1/events:track', {
      clientSecret: 'test-secret',
      events: [{ eventName: 'x'.repeat(100 * 1024) }],
    });
    expect(oversized.status).toBe(413);
    expect(await oversized.text()).toMatch(/status 6/);
  });

  it('holds every POST for the log flusher', async () => {
    const { call, held } = await newApp();
    await call('POST', '/v1/flags:resolve', resolveBody('flags/plain'));
    await call('GET', '/v1/state:etag');
    expect(held).toHaveLength(1);
  });

  describe('apply', () => {
    it('forces apply by default, logging the exposure at resolve time', async () => {
      const { call, resolver, logs } = await newApp();
      await call('POST', '/v1/flags:resolve', resolveBody('flags/plain', 'u1', { apply: false }));
      resolver.flushLogs({ waitUntil: () => {} });
      expect(logs.length).toBeGreaterThan(0);
    });

    it('round-trips a deferred apply through an encrypted token', async () => {
      const { call, tokenKey, failures } = await newApp({ forceApply: false });
      const res = await call('POST', '/v1/flags:resolve', resolveBody('flags/plain', 'u1', { apply: false }));
      const { resolveToken } = (await res.json()) as { resolveToken: string };
      const sealed = Uint8Array.from(atob(resolveToken), c => c.charCodeAt(0));
      await expect(decryptToken(tokenKey, sealed)).resolves.toBeInstanceOf(Uint8Array);

      const applied = await call('POST', '/v1/flags:apply', {
        flags: [{ flag: 'flags/plain', applyTime: new Date().toISOString() }],
        clientSecret: 'test-secret',
        resolveToken,
        sendTime: new Date().toISOString(),
      });
      expect(applied.status).toBe(200);
      expect(await applied.json()).toEqual({});
      expect(failures).toEqual([]);
    });

    it('accepts an empty token as a no-op', async () => {
      const { call } = await newApp();
      const res = await call('POST', '/v1/flags:apply', { flags: [], clientSecret: 'test-secret', resolveToken: '' });
      expect(res.status).toBe(200);
    });

    it('rejects a tampered token with 400', async () => {
      const { call } = await newApp({ forceApply: false });
      const res = await call('POST', '/v1/flags:resolve', resolveBody('flags/plain', 'u1', { apply: false }));
      const { resolveToken } = (await res.json()) as { resolveToken: string };
      const bytes = Uint8Array.from(atob(resolveToken), c => c.charCodeAt(0));
      bytes[20]! ^= 1;
      const applied = await call('POST', '/v1/flags:apply', {
        flags: [{ flag: 'flags/plain' }],
        clientSecret: 'test-secret',
        resolveToken: btoa(String.fromCharCode(...bytes)),
      });
      expect(applied.status).toBe(400);
    });

    it('rejects a token sealed under another key', async () => {
      const { call } = await newApp();
      const other = await importTokenKey(btoa(String.fromCharCode(...new Uint8Array(16))));
      const sealed = await encryptToken(other, new Uint8Array([1, 2, 3]));
      const applied = await call('POST', '/v1/flags:apply', {
        flags: [],
        clientSecret: 'test-secret',
        resolveToken: btoa(String.fromCharCode(...sealed)),
      });
      expect(applied.status).toBe(400);
    });
  });

  describe('sticky assignments', () => {
    it('resolves as not supported without KV', async () => {
      const { call } = await newApp({ module: intakeModule });
      const res = await call('POST', '/v1/flags:resolve', resolveBody('flags/intake'));
      expect(((await res.json()) as any).resolvedFlags[0].reason).toBe('RESOLVE_REASON_MATERIALIZATION_NOT_SUPPORTED');
    });

    it('writes an assignment to KV and keeps it', async () => {
      const kv = new FakeKv();
      const { call, held } = await newApp({ module: intakeModule, kv });
      const first = (await (await call('POST', '/v1/flags:resolve', resolveBody('flags/intake'))).json()) as any;
      const variant = first.resolvedFlags[0].variant;
      await Promise.race([Promise.all(held), new Promise(r => setTimeout(r, 50))]); // KV writes settle
      expect([...kv.data]).toEqual([['mat:u1:materializedSegments/intake:flags/intake/rules/experiment', variant]]);

      // Flip the stored variant: the next resolve must follow KV, not bucketing.
      const other = variant.endsWith('/a') ? 'flags/intake/variants/b' : 'flags/intake/variants/a';
      kv.data.set('mat:u1:materializedSegments/intake:flags/intake/rules/experiment', other);
      const again = (await (await call('POST', '/v1/flags:resolve', resolveBody('flags/intake'))).json()) as any;
      expect(again.resolvedFlags[0].variant).toBe(other);
    });
  });
});
