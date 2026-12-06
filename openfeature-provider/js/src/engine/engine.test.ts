import { describe, expect, it } from 'vitest';
import type { MaterializationStore } from '../host/resolver';
import { ResolveFlagsRequest, ResolveReason } from '../proto/confidence/flags/resolver/v1/types';
import type { Materialization_Record } from '../proto/confidence/flags/wasm/v1/api';
import { Backend, testModule } from '../testutil/backend';
import { ClosedError, Engine, type EngineConfig, NotReadyError, TerminalError } from './engine';

function newEngine(backend: Backend, overrides: Partial<EngineConfig> = {}) {
  const warnings: string[] = [];
  const errors: string[] = [];
  const engine = Engine.create({
    ...backend.options(),
    logger: {
      warn: (m, e) => void warnings.push(`${m}: ${e}`),
      error: (m, e) => void errors.push(`${m}: ${e}`),
    },
    retryIntervalMs: 5,
    pollIntervalMs: 60_000,
    flushIntervalMs: 60_000,
    ...overrides,
  });
  return { engine, warnings, errors };
}

const request = (unit: string, flag = 'flags/plain', apply = true) =>
  ResolveFlagsRequest.fromPartial({
    flags: [flag],
    clientSecret: 'test-secret',
    apply,
    evaluationContext: { targeting_key: unit },
  });

/** A store whose reads wait until released. */
function blockingStore() {
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  let entered!: () => void;
  const reading = new Promise<void>(r => (entered = r));
  const store: MaterializationStore = {
    async read(): Promise<Materialization_Record[]> {
      entered();
      await gate;
      return [];
    },
    write() {},
  };
  return { store, release, reading };
}

/** Lets the engine poll now, as its scheduler would. */
const poll = (engine: Engine) => (engine as unknown as { load(): Promise<void> }).load();

describe('Engine', () => {
  it('starts with the published module and resolves', async () => {
    const backend = new Backend();
    await backend.publish('basic-st');
    const { engine } = newEngine(backend);
    const e = await engine;
    await e.start(1_000);
    const response = await e.resolve(request('u1'));
    expect(response.resolvedFlags[0]?.variant).toBe('flags/plain/variants/on');
    expect(response.resolvedFlags[0]?.reason).toBe(ResolveReason.RESOLVE_REASON_MATCH);
    await e.close(1_000);
  });

  it('ships logs with the log token on close, then refuses calls', async () => {
    const backend = new Backend();
    await backend.publish('basic-st', 'token-1');
    const e = await newEngine(backend).engine;
    await e.start(1_000);
    await e.resolve(request('u1'));
    await e.resolve(request('u2'));
    await e.close(1_000);
    expect(backend.assigned()).toBe(2);
    expect(backend.ingested.every(i => i.token === 'token-1')).toBe(true);
    await expect(e.resolve(request('u3'))).rejects.toBeInstanceOf(ClosedError);
  });

  it('keeps serving across a swap and flushes the retired module with its own token', async () => {
    const backend = new Backend();
    await backend.publish('basic-st', 'token-1');
    const e = await newEngine(backend).engine;
    await e.start(1_000);
    await e.resolve(request('u1'));
    await backend.publish('intake-st', 'token-2');
    await poll(e);
    expect(backend.ingested.map(i => i.token)).toEqual(['token-1']); // flushed on retirement
    const response = await e.resolve(request('u1', 'flags/intake'));
    expect(response.resolvedFlags[0]?.flag).toBe('flags/intake');
    await e.close(1_000);
    expect(backend.ingested.at(-1)?.token).toBe('token-2');
  });

  it('retires a module only once a resolve suspended on it returns', async () => {
    const backend = new Backend();
    await backend.publish('basic-st', 'token-1');
    const e = await newEngine(backend).engine;
    await e.start(1_000);
    const { store, release, reading } = blockingStore();
    const suspended = e.resolve(request('u1', 'flags/sticky'), store);
    await reading;
    await backend.publish('intake-st', 'token-2');
    await poll(e);
    expect(backend.ingested).toEqual([]); // the old module still has a call in flight
    release();
    const response = await suspended;
    expect(response.resolvedFlags[0]?.flag).toBe('flags/sticky');
    await new Promise(r => setTimeout(r, 0));
    expect(backend.ingested.map(i => i.token)).toEqual(['token-1']);
    await e.close(1_000);
  });

  it('polls quietly while the module is unchanged', async () => {
    const backend = new Backend();
    await backend.publish('basic-st');
    const { engine, warnings } = newEngine(backend);
    const e = await engine;
    await e.start(1_000);
    await poll(e);
    await poll(e);
    expect(backend.conditionalHits).toBe(2);
    expect(warnings).toEqual([]);
    await e.close(1_000);
  });

  it('retries startup until the module is published', async () => {
    const backend = new Backend();
    backend.fail(503);
    const e = await newEngine(backend).engine;
    const started = e.start(1_000);
    await new Promise(r => setTimeout(r, 20));
    await backend.publish('basic-st');
    await started;
    expect((await e.resolve(request('u1'))).resolvedFlags).toHaveLength(1);
    await e.close(1_000);
  });

  it('registers the profile, reports not ready at the init timeout, and signals ready later', async () => {
    const backend = new Backend();
    let ready = 0;
    const e = await newEngine(backend, { onReady: () => ready++ }).engine;
    await expect(e.start(30)).rejects.toBeInstanceOf(NotReadyError);
    expect(backend.registrations).toBe(1);
    await expect(e.resolve(request('u1'))).rejects.toBeInstanceOf(NotReadyError);
    await backend.publish('basic-st');
    await poll(e);
    expect(ready).toBe(1);
    expect((await e.resolve(request('u1'))).resolvedFlags).toHaveLength(1);
    await e.close(1_000);
  });

  it.each([
    ['a rejected credential', (b: Backend) => b.fail(403)],
    ['a threaded module', (b: Backend) => b.publish('basic')],
    ['a module that is not wasm', (b: Backend) => b.publish(new Uint8Array([1, 2, 3]))],
  ])('fails startup at once on %s', async (_, setup) => {
    const backend = new Backend();
    await setup(backend);
    const e = await newEngine(backend).engine;
    const started = Date.now();
    const error = await e.start(5_000).catch((x: unknown) => x);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(error).toBeInstanceOf(TerminalError);
    await e.close(100);
  });

  it('rejects a malformed encryption key without echoing it', async () => {
    const backend = new Backend();
    const error = await newEngine(backend, { encryptionKey: 'abc' }).engine.catch((x: unknown) => x as Error);
    expect(error).toBeInstanceOf(TerminalError);
    expect((error as Error).message).not.toContain('abc');
  });

  it('keeps the current module when an update fails to install', async () => {
    const backend = new Backend();
    await backend.publish('basic-st');
    const e = await newEngine(backend).engine;
    await e.start(1_000);
    await backend.publish(testModule('basic'));
    await expect(poll(e)).rejects.toBeInstanceOf(TerminalError);
    expect((await e.resolve(request('u1'))).resolvedFlags).toHaveLength(1);
    await e.close(1_000);
  });

  it('close honours its deadline with a resolve in flight, and ships the logs when it returns', async () => {
    const backend = new Backend();
    await backend.publish('basic-st');
    const e = await newEngine(backend).engine;
    await e.start(1_000);
    await e.resolve(request('u0'));
    const { store, release, reading } = blockingStore();
    const suspended = e.resolve(request('u1', 'flags/sticky'), store);
    await reading;
    await expect(e.close(20)).rejects.toThrow(/still in flight/);
    expect(backend.ingested).toEqual([]);
    release();
    await suspended;
    await new Promise(r => setTimeout(r, 10));
    expect(backend.assigned()).toBeGreaterThanOrEqual(1);
  });

  it('logs no exposures in NONE mode, and every one in ALL mode', async () => {
    for (const [mode, expected] of [
      ['NONE', 0],
      ['ALL', 3],
    ] as const) {
      const backend = new Backend();
      await backend.publish('basic-st');
      const e = await newEngine(backend, { exposureMode: mode }).engine;
      await e.start(1_000);
      for (let i = 0; i < 3; i++) await e.resolve(request('u1'));
      await e.close(1_000);
      expect(backend.assigned()).toBe(expected);
    }
  });

  it('deduplicates exposures by default', async () => {
    const backend = new Backend();
    await backend.publish('basic-st');
    const e = await newEngine(backend).engine;
    await e.start(1_000);
    for (let i = 0; i < 3; i++) await e.resolve(request('u1'));
    await e.close(1_000);
    expect(backend.assigned()).toBe(1);
  });
});
