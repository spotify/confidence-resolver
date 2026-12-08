import { describe, expect, it } from 'vitest';
import type { MaterializationStore } from '../host/resolver';
import { ResolveFlagsRequest, ResolveReason } from '../proto/confidence/flags/resolver/v1/types';
import type { Materialization_Record } from '../proto/confidence/flags/wasm/v1/api';
import { Backend, testModule } from '../testutil/backend';
import { type Filter, NEVER_SEEN } from '../host/filter';
import { ModuleTrapCause } from '../proto/confidence/flags/wasm/v1/telemetry';
import {
  ClosedError,
  Engine,
  type EngineConfig,
  MAX_REPLACEMENTS,
  ModuleFailedError,
  NotReadyError,
  TerminalError,
} from './engine';

// (func (param i64) (result i32) unreachable), exported as `seen`.
const trap = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 0x60, 1, 0x7e, 1, 0x7f, 3, 2, 1, 0, 7, 8, 1, 4, 115, 101, 101, 110, 0, 0,
      10, 5, 1, 3, 0, 0x00, 0x0b,
    ]),
  ),
).exports.seen as Filter;

/** An exposure filter that traps while `on`. */
function trapSwitch() {
  const s: { on: boolean; filter: Filter } = {
    on: false,
    filter: ((fp: bigint) => (s.on ? trap(fp) : NEVER_SEEN(fp))) as Filter,
  };
  return s;
}

/** Module traps reported across every ingested batch. */
const reportedTraps = (backend: Backend) =>
  backend.ingested
    .flatMap(i => i.request.telemetry)
    .flatMap(t => t.moduleTraps?.points ?? [])
    .reduce((n, p) => {
      expect(p.labels).toEqual([ModuleTrapCause.MODULE_TRAP_CAUSE_TRAP]);
      return n + Number(p.delta);
    }, 0);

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

  it('reports a trap with the next flag logs', async () => {
    const backend = new Backend();
    await backend.publish('basic-st');
    const sw = trapSwitch();
    const e = await newEngine(backend, { applyFilter: sw.filter }).engine;
    await e.start(1_000);
    sw.on = true;
    await expect(e.resolve(request('u1'))).rejects.toThrow();
    sw.on = false;
    await e.resolve(request('u2'));
    await e.close(1_000);
    expect(reportedTraps(backend)).toBe(1);
    expect(backend.assigned()).toBe(1);
  });

  it('gives up on a module that keeps trapping, until a new one is published', async () => {
    const backend = new Backend();
    await backend.publish('basic-st');
    const sw = trapSwitch();
    const { engine, errors } = newEngine(backend, { applyFilter: sw.filter });
    const e = await engine;
    await e.start(1_000);
    sw.on = true;
    for (let i = 0; i <= MAX_REPLACEMENTS; i++) await expect(e.resolve(request(`u${i}`))).rejects.toThrow();
    await expect(e.resolve(request('u'))).rejects.toBeInstanceOf(ModuleFailedError); // fails fast
    expect(e.metrics(false)).toBe('');
    expect(errors.filter(m => m.includes('giving up'))).toHaveLength(1);
    await new Promise(r => setTimeout(r, 0));
    expect(reportedTraps(backend)).toBe(MAX_REPLACEMENTS + 1); // sent on their own

    sw.on = false;
    await backend.publish('basic-st');
    await poll(e);
    await e.resolve(request('u'));
    sw.on = true; // the new module gets a fresh budget
    for (let i = 0; i < MAX_REPLACEMENTS; i++) await expect(e.resolve(request(`v${i}`))).rejects.toThrow();
    sw.on = false;
    await e.resolve(request('w'));
    await e.close(1_000);
  });

  it('installs the next module while a retired one is still delivering its logs', async () => {
    const backend = new Backend();
    await backend.publish('basic-st', 'token-1');
    const e = await newEngine(backend).engine;
    await e.start(1_000);
    await e.resolve(request('u1'));
    let release!: () => void;
    backend.ingestGate = new Promise(r => (release = r));
    await backend.publish('intake-st', 'token-2');
    await poll(e); // retires the first module; its delivery is held open
    await backend.publish('basic-st', 'token-3');
    await poll(e);
    expect((await e.resolve(request('u1'))).resolvedFlags[0]?.flag).toBe('flags/plain');
    expect(backend.ingested).toEqual([]);
    release();
    await e.close(1_000);
    expect(backend.ingested.map(i => i.token)).toContain('token-1');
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

  it('gives up waiting at the deadline while a fetch is in flight, and signals ready once it lands', async () => {
    const backend = new Backend();
    await backend.publish('basic-st');
    let release!: () => void;
    backend.cdnGate = new Promise(r => (release = r));
    let ready = 0;
    const e = await newEngine(backend, { onReady: () => ready++ }).engine;
    const started = Date.now();
    await expect(e.start(50)).rejects.toBeInstanceOf(NotReadyError);
    expect(Date.now() - started).toBeLessThan(500);
    expect(ready).toBe(0);
    release();
    await new Promise(r => setTimeout(r, 20));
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
