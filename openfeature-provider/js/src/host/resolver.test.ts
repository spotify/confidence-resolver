import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { ApplyFlagsRequest } from '../proto/confidence/flags/resolver/v1/api';
import { ResolveFlagsRequest, ResolveReason } from '../proto/confidence/flags/resolver/v1/types';
import {
  ErrorCode,
  EvaluateRequest,
  Materialization_Record,
  ResolveProcessResponse_Error_Code,
  TrackRequest,
  WriteFlagLogsRequest,
} from '../proto/confidence/flags/wasm/v1/api';
import { ALWAYS_SEEN, dedupeFilter, type Filter, NEVER_SEEN } from './filter';
import {
  type Context,
  type HostConfig,
  type MaterializationStore,
  PoisonedError,
  ResolveError,
  Resolver,
} from './resolver';
import { InvalidModuleError, validateModule } from './module';

const compile = (bytes: Uint8Array) => new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>);

const testdata = new URL('../../../testdata/modules/', import.meta.url);
const flagModule = compile(readFileSync(new URL('basic-st.wasm', testdata)));
const intakeModule = compile(readFileSync(new URL('intake-st.wasm', testdata)));
const threadedModule = compile(readFileSync(new URL('basic.wasm', testdata)));
const filterModule = compile(readFileSync(new URL('./assets/dedupe-filter.wasm', import.meta.url)));

// (func (param i64) (result i32) unreachable), exported as `seen`.
const trapModule = compile(
  new Uint8Array([
    0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 0x60, 1, 0x7e, 1, 0x7f, 3, 2, 1, 0, 7, 8, 1, 4, 115, 101, 101, 110, 0, 0, 10,
    5, 1, 3, 0, 0x00, 0x0b,
  ]),
);
const trap = new WebAssembly.Instance(trapModule).exports.seen as Filter;

function newResolver(overrides: Partial<HostConfig> = {}) {
  const logs: Uint8Array[] = [];
  const failures: unknown[] = [];
  const poisons: PoisonedError[] = [];
  const resolver = new Resolver({
    module: flagModule,
    applyFilter: dedupeFilter(filterModule, 8),
    schemaFilter: dedupeFilter(filterModule, 2),
    writeLogs: b => void logs.push(b),
    reportFailure: e => failures.push(e),
    onPoison: e => poisons.push(e),
    ...overrides,
  });
  return { resolver, logs, failures, poisons };
}

/** A request context for calls that don't check what is handed to waitUntil. */
const ctx: Context = { waitUntil: () => {} };

/** A store answering from a fixed record list, counting calls. */
class FakeStore implements MaterializationStore {
  reads = 0;
  writes: Materialization_Record[] = [];
  constructor(
    private readonly records: Materialization_Record[] = [],
    private readonly onRead: () => Promise<void> | void = () => {},
  ) {}
  async read(requested: Materialization_Record[]) {
    this.reads++;
    await this.onRead();
    return this.records.filter(r => requested.some(q => q.unit === r.unit && q.materialization === r.materialization));
  }
  write(assignments: Materialization_Record[]) {
    this.writes.push(...assignments);
  }
}

function request(unit: string, flag: string | string[], apply = true, clientSecret = 'test-secret') {
  return ResolveFlagsRequest.fromPartial({
    flags: Array.isArray(flag) ? flag : [flag],
    clientSecret,
    apply,
    evaluationContext: { targeting_key: unit },
  });
}

function resolve(resolver: Resolver, unit: string, flag: string, apply = true, store = new FakeStore()) {
  return resolver.resolve(request(unit, flag, apply), ctx, store);
}

/** Flushes and returns the number of FlagAssigned entries emitted. */
function flushAssigned(resolver: Resolver, logs: Uint8Array[]): number {
  resolver.flushLogs(ctx);
  const n = logs.reduce((sum, b) => sum + WriteFlagLogsRequest.decode(b).flagAssigned.length, 0);
  logs.length = 0;
  return n;
}

const stickyRecord = Materialization_Record.fromPartial({
  unit: 'u1',
  materialization: 'materializedSegments/sticky',
  rule: 'flags/sticky/rules/paused',
  variant: 'flags/sticky/variants/sticky',
});

/** A promise and its resolve function, to hold a store read open. */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>(r => (open = r));
  return { promise, open };
}

describe('validateModule', () => {
  it('accepts the single-threaded module', () => {
    expect(() => validateModule(flagModule)).not.toThrow();
  });

  it('rejects the threaded module', () => {
    expect(() => validateModule(threadedModule)).toThrow(InvalidModuleError);
    expect(() => validateModule(threadedModule)).toThrow(/host\.memory/);
  });

  it('rejects a module that is not a flag module', () => {
    expect(() => validateModule(filterModule)).toThrow(/missing function export resolve_process_start/);
  });
});

describe('Resolver', () => {
  it('resolves a plain flag', async () => {
    const { resolver } = newResolver();
    const store = new FakeStore();
    const response = await resolver.resolve(request('u1', 'flags/plain'), ctx, store);
    expect(response.resolvedFlags).toHaveLength(1);
    const [flag] = response.resolvedFlags;
    expect(flag?.flag).toBe('flags/plain');
    expect(flag?.variant).toBe('flags/plain/variants/on');
    expect(flag?.reason).toBe(ResolveReason.RESOLVE_REASON_MATCH);
    expect(flag?.value).toMatchObject({ enabled: true, message: 'hello', count: 42, nested: { label: 'inner' } });
    expect(store.reads).toBe(0);
    expect(store.writes).toEqual([]);
  });

  it('rejects an unknown client secret', async () => {
    const { resolver } = newResolver();
    const error = await resolver
      .resolve(request('u1', 'flags/plain', true, 'nope'), ctx, new FakeStore())
      .catch(e => e);
    expect(error).toBeInstanceOf(ResolveError);
    expect((error as ResolveError).code).toBe(ResolveProcessResponse_Error_Code.UNAUTHENTICATED);
  });

  describe('materializations', () => {
    it('reads the store and resumes, with or without a record', async () => {
      const { resolver } = newResolver();
      for (const [records, variant] of [
        [[stickyRecord], 'flags/sticky/variants/sticky'],
        [[], 'flags/sticky/variants/fresh'],
      ] as const) {
        const store = new FakeStore([...records]);
        const response = await resolve(resolver, 'u1', 'flags/sticky', true, store);
        expect(store.reads).toBe(1);
        expect(response.resolvedFlags[0]?.variant).toBe(variant);
      }
      expect(resolver.discardCalls()).toBe(0);
    });

    it('resolves without materializations when there is no store', async () => {
      const { resolver } = newResolver();
      const response = await resolver.resolve(request('u1', ['flags/sticky', 'flags/plain']), ctx);
      const byFlag = Object.fromEntries(response.resolvedFlags.map(f => [f.flag, f]));
      expect(byFlag['flags/sticky']?.reason).toBe(ResolveReason.RESOLVE_REASON_MATERIALIZATION_NOT_SUPPORTED);
      expect(byFlag['flags/sticky']?.variant).toBe('');
      expect(byFlag['flags/plain']?.variant).toBe('flags/plain/variants/on');
      expect(resolver.discardCalls()).toBe(0);
    });

    it('resolves without materializations when the store read fails, and reports it', async () => {
      const { resolver, failures } = newResolver({ module: intakeModule });
      const store = new FakeStore([], () => {
        throw new Error('kv down');
      });
      const response = await resolve(resolver, 'u1', 'flags/intake', true, store);
      expect(response.resolvedFlags[0]?.reason).toBe(ResolveReason.RESOLVE_REASON_MATERIALIZATION_NOT_SUPPORTED);
      expect(store.writes).toEqual([]); // an outage must not overwrite the real assignment
      expect(failures).toHaveLength(1);
      expect(String(failures[0])).toMatch(/materialization read failed/);
      expect(resolver.discardCalls()).toBe(0);
    });

    it('writes the assignment of a new unit, and keeps a recorded one', async () => {
      const { resolver } = newResolver({ module: intakeModule });
      const fresh = new FakeStore();
      const first = await resolve(resolver, 'u1', 'flags/intake', true, fresh);
      const variant = first.resolvedFlags[0]?.variant;
      expect(variant).toMatch(/^flags\/intake\/variants\/[ab]$/);
      expect(fresh.writes).toEqual([
        { unit: 'u1', materialization: 'materializedSegments/intake', rule: 'flags/intake/rules/experiment', variant },
      ]);

      const other = variant === 'flags/intake/variants/a' ? 'flags/intake/variants/b' : 'flags/intake/variants/a';
      const recorded = new FakeStore([{ ...fresh.writes[0]!, variant: other }]);
      const again = await resolve(resolver, 'u1', 'flags/intake', true, recorded);
      expect(again.resolvedFlags[0]?.variant).toBe(other);
      expect(recorded.writes).toEqual([]);
    });

    it('does not wait for writes, and reports a write that throws', async () => {
      const { resolver, failures } = newResolver({ module: intakeModule });
      const store: MaterializationStore = {
        read: async () => [],
        write: () => {
          throw new Error('store full');
        },
      };
      expect((await resolver.resolve(request('u1', 'flags/intake'), ctx, store)).resolvedFlags).toHaveLength(1);
      expect(String(failures[0])).toMatch(/materialization write failed/);
    });

    it('interleaves suspended resolves', async () => {
      const { resolver } = newResolver();
      const held = gate();
      const slow = resolve(resolver, 'u1', 'flags/sticky', true, new FakeStore([stickyRecord], () => held.promise));
      const fast = await resolve(resolver, 'u1', 'flags/sticky', true, new FakeStore());
      expect(fast.resolvedFlags[0]?.variant).toBe('flags/sticky/variants/fresh');
      expect((await resolve(resolver, 'u2', 'flags/plain')).resolvedFlags).toHaveLength(1);
      held.open();
      expect((await slow).resolvedFlags[0]?.variant).toBe('flags/sticky/variants/sticky');
      expect(resolver.discardCalls()).toBe(0);
    });
  });

  describe('evaluate', () => {
    const evaluation = (flagKey: string, defaultValue: unknown) =>
      EvaluateRequest.fromPartial({ flagKey, defaultValue: defaultValue as never });

    it('evaluates paths, defaults and errors against one resolve', async () => {
      const { resolver } = newResolver();
      const details = await resolver.evaluate(
        request('u1', 'flags/plain'),
        [
          evaluation('plain.count', 0),
          evaluation('plain.ratio', 0),
          evaluation('plain.nested.label', ''),
          evaluation('plain.count', 0.5),
          evaluation('plain.message', 0),
          evaluation('missing', 1),
        ],
        ctx,
      );
      expect(details.map(d => [d.value, d.errorCode])).toEqual([
        [42, ErrorCode.ERROR_CODE_UNSPECIFIED],
        [0.5, ErrorCode.ERROR_CODE_UNSPECIFIED],
        ['inner', ErrorCode.ERROR_CODE_UNSPECIFIED],
        [0.5, ErrorCode.ERROR_CODE_TYPE_MISMATCH],
        [0, ErrorCode.ERROR_CODE_TYPE_MISMATCH],
        [1, ErrorCode.ERROR_CODE_FLAG_NOT_FOUND],
      ]);
      expect(details[0]).toMatchObject({
        variant: 'flags/plain/variants/on',
        reason: ResolveReason.RESOLVE_REASON_MATCH,
      });
    });

    it('evaluates after resuming a suspended resolve', async () => {
      const { resolver } = newResolver();
      const store = new FakeStore([stickyRecord]);
      const [details] = await resolver.evaluate(
        request('u1', 'flags/sticky'),
        [evaluation('sticky.value', 0)],
        ctx,
        store,
      );
      expect(store.reads).toBe(1);
      expect(details).toMatchObject({ value: 99.99, variant: 'flags/sticky/variants/sticky' });
    });

    it('frees what it allocates', async () => {
      const { resolver } = newResolver();
      const run = () => resolver.evaluate(request('u1', 'flags/plain'), [evaluation('plain', {})], ctx);
      for (let i = 0; i < 100; i++) await run();
      const before = resolver.memoryBytes();
      for (let i = 0; i < 5_000; i++) await run();
      expect(resolver.memoryBytes()).toBe(before);
    });

    it('logs an exposure, as resolve does', async () => {
      const { resolver, logs } = newResolver({ applyFilter: NEVER_SEEN });
      await resolver.evaluate(request('u1', 'flags/plain'), [evaluation('plain.enabled', false)], ctx);
      expect(flushAssigned(resolver, logs)).toBe(1);
    });
  });

  describe('memory', () => {
    /** Runs `cycle` until warm, then asserts many more cycles don't grow the module's memory. */
    async function stable(resolver: Resolver, cycle: (i: number) => Promise<unknown> | unknown) {
      for (let i = 0; i < 200; i++) await cycle(i);
      const before = resolver.memoryBytes();
      for (let i = 0; i < 5_000; i++) await cycle(i);
      expect(resolver.memoryBytes()).toBe(before);
    }

    it('is stable across resolve and flush', async () => {
      const { resolver } = newResolver({ applyFilter: NEVER_SEEN });
      await stable(resolver, async i => {
        await resolve(resolver, `u${i}`, 'flags/plain');
        resolver.flushLogs(ctx);
      });
    });

    it('is stable across resolves suspended on the store and resumed', async () => {
      const { resolver } = newResolver();
      const store = new FakeStore([stickyRecord]);
      await stable(resolver, async () => {
        await resolve(resolver, 'u1', 'flags/sticky', true, store);
        resolver.flushLogs(ctx);
      });
      expect(store.reads).toBeGreaterThan(5_000);
    });

    it('is stable across applyFlags', async () => {
      const { resolver } = newResolver({ applyFilter: NEVER_SEEN });
      const { resolveToken } = await resolve(resolver, 'u1', 'flags/plain', false);
      const apply = ApplyFlagsRequest.fromPartial({
        flags: [{ flag: 'flags/plain' }],
        clientSecret: 'test-secret',
        resolveToken,
      });
      await stable(resolver, () => {
        resolver.applyFlags(apply, ctx);
        resolver.flushLogs(ctx);
      });
    });

    it('is stable on the instance that replaces a trapped one', async () => {
      let trapping = true;
      const { resolver } = newResolver({ applyFilter: fp => (trapping ? trap(fp) : NEVER_SEEN(fp)) });
      await expect(resolve(resolver, 'u0', 'flags/plain')).rejects.toThrow(PoisonedError);
      trapping = false;
      await stable(resolver, async i => {
        await resolve(resolver, `u${i}`, 'flags/plain');
        resolver.flushLogs(ctx);
      });
    });
  });

  describe('logs', () => {
    it('emits logs on flush', async () => {
      const { resolver, logs } = newResolver();
      await resolve(resolver, 'u1', 'flags/plain');
      expect(flushAssigned(resolver, logs)).toBe(1);
      expect(flushAssigned(resolver, logs)).toBe(0);
    });

    it('flushes on its own high-water mark', async () => {
      const { resolver, logs } = newResolver();
      for (let i = 0; i < 5000 && logs.length === 0; i++) await resolve(resolver, `u${i}`, 'flags/plain');
      expect(logs.length).toBeGreaterThan(0);
      for (const b of logs) expect(b.length).toBeLessThanOrEqual(512 * 1024);
    });

    it('hands a delivery to the waitUntil of the call that emitted it', async () => {
      const delivery = Promise.resolve();
      const { resolver } = newResolver({ writeLogs: () => delivery });
      await resolve(resolver, 'u1', 'flags/plain');
      const held: Promise<unknown>[] = [];
      const other: Promise<unknown>[] = [];
      await resolver.resolve(request('u2', 'flags/plain'), { waitUntil: p => other.push(p) });
      resolver.flushLogs({ waitUntil: p => held.push(p) });
      expect(held).toEqual([delivery]);
      expect(other).toEqual([]);
    });

    it('dedupes exposures with the dedupe filter', async () => {
      const { resolver, logs } = newResolver();
      await resolve(resolver, 'u1', 'flags/plain');
      await resolve(resolver, 'u1', 'flags/plain');
      expect(flushAssigned(resolver, logs)).toBe(1);
    });

    it('honours NEVER_SEEN and ALWAYS_SEEN', async () => {
      for (const [filter, want] of [
        [NEVER_SEEN, 2],
        [ALWAYS_SEEN, 0],
      ] as const) {
        const { resolver, logs } = newResolver({ applyFilter: filter });
        await resolve(resolver, 'u1', 'flags/plain');
        await resolve(resolver, 'u1', 'flags/plain');
        expect(flushAssigned(resolver, logs)).toBe(want);
      }
    });

    it('applies flags from a deferred resolve token', async () => {
      const { resolver, logs } = newResolver();
      const response = await resolve(resolver, 'u1', 'flags/plain', false);
      expect(flushAssigned(resolver, logs)).toBe(0);
      resolver.applyFlags(
        ApplyFlagsRequest.fromPartial({
          flags: [{ flag: 'flags/plain' }],
          clientSecret: 'test-secret',
          resolveToken: response.resolveToken,
        }),
        ctx,
      );
      expect(flushAssigned(resolver, logs)).toBe(1);
    });

    it('rejects apply with an unknown client secret', async () => {
      const { resolver } = newResolver();
      const response = await resolve(resolver, 'u1', 'flags/plain', false);
      const apply = ApplyFlagsRequest.fromPartial({
        flags: [{ flag: 'flags/plain' }],
        clientSecret: 'nope',
        resolveToken: response.resolveToken,
      });
      expect(() => resolver.applyFlags(apply, ctx)).toThrow(ResolveError);
    });

    it('reports a failing log receiver and keeps resolving', async () => {
      const writeLogs = vi.fn(() => {
        throw new Error('boom');
      });
      const { resolver, failures } = newResolver({ writeLogs });
      await resolve(resolver, 'u1', 'flags/plain');
      resolver.flushLogs(ctx);
      expect(writeLogs).toHaveBeenCalled();
      expect(failures).toHaveLength(1);
      expect((await resolve(resolver, 'u2', 'flags/plain')).resolvedFlags).toHaveLength(1);
    });

    it('does nothing on flush before the first call', () => {
      const { resolver, logs } = newResolver();
      resolver.flushLogs(ctx);
      expect(logs).toEqual([]);
      expect(resolver.memoryBytes()).toBe(0);
    });
  });

  describe('track', () => {
    const trackRequest = (overrides: Partial<TrackRequest> = {}) =>
      TrackRequest.fromPartial({
        clientSecret: 'test-secret',
        context: { targeting_key: 'u1' },
        events: [{ eventName: 'purchased', value: 9.99, data: { sku: 'abc' } }],
        ...overrides,
      });

    /** Flushes and returns the TrackedEvents records emitted. */
    function flushTracked(resolver: Resolver, logs: Uint8Array[]) {
      resolver.flushLogs(ctx);
      const records = logs.flatMap(b => WriteFlagLogsRequest.decode(b).trackedEvents);
      logs.length = 0;
      return records;
    }

    it('stores events and delivers them with the logs', () => {
      const { resolver, logs } = newResolver();
      resolver.track(trackRequest(), ctx);
      const [record] = flushTracked(resolver, logs);
      expect(record).toMatchObject({
        context: { targeting_key: 'u1' },
        events: [{ eventDefinition: 'eventDefinitions/purchased', payload: { value: 9.99, sku: 'abc' } }],
      });
      expect(record!.events[0]!.eventTime).toBeInstanceOf(Date);
      expect(flushTracked(resolver, logs)).toHaveLength(0);
    });

    it('keeps an explicit value of 0', () => {
      const { resolver, logs } = newResolver();
      resolver.track(trackRequest({ events: [{ eventName: 'x', value: 0 }] }), ctx);
      const [record] = flushTracked(resolver, logs);
      expect(record!.events[0]).toMatchObject({ payload: { value: 0 } });
    });

    it('is a no-op without events', () => {
      const { resolver, logs } = newResolver();
      resolver.track(trackRequest({ events: [] }), ctx);
      resolver.flushLogs(ctx);
      expect(logs).toHaveLength(0);
    });

    it('rejects an unknown client secret', () => {
      const { resolver } = newResolver();
      expect(() => resolver.track(trackRequest({ clientSecret: 'nope' }), ctx)).toThrow(ResolveError);
    });
  });

  describe('traps', () => {
    function trappingResolver() {
      let trapping = false;
      const applyFilter: Filter = fp => (trapping ? trap(fp) : NEVER_SEEN(fp));
      return { ...newResolver({ applyFilter }), setTrapping: (on: boolean) => (trapping = on) };
    }

    it('poisons the instance on any exception through the module, not only a trap', async () => {
      let throwing = false;
      const applyFilter: Filter = fp => {
        if (throwing) throw new RangeError('Maximum call stack size exceeded');
        return NEVER_SEEN(fp);
      };
      const { resolver, poisons } = newResolver({ applyFilter });
      throwing = true;
      await expect(resolve(resolver, 'u1', 'flags/plain')).rejects.toThrow(PoisonedError);
      expect(poisons).toHaveLength(1);
      expect(poisons[0]!.cause).toBeInstanceOf(RangeError);
      throwing = false;
      expect((await resolve(resolver, 'u2', 'flags/plain')).resolvedFlags).toHaveLength(1);
    });

    it('drops the instance and recovers on the next call', async () => {
      const { resolver, poisons, setTrapping } = trappingResolver();
      await resolve(resolver, 'u1', 'flags/plain');
      setTrapping(true);
      await expect(resolve(resolver, 'u2', 'flags/plain')).rejects.toThrow(PoisonedError);
      expect(poisons).toHaveLength(1);
      setTrapping(false);
      expect((await resolve(resolver, 'u3', 'flags/plain')).resolvedFlags).toHaveLength(1);
    });

    it('fails a resolve suspended across a trap, without discarding', async () => {
      const { resolver, setTrapping } = trappingResolver();
      const held = gate();
      const suspended = resolve(resolver, 'u1', 'flags/sticky', true, new FakeStore([], () => held.promise));
      setTrapping(true);
      await expect(resolve(resolver, 'u2', 'flags/plain')).rejects.toThrow(PoisonedError);
      setTrapping(false);
      held.open();
      await expect(suspended).rejects.toThrow(/trapped while the resolve was suspended/);
      expect(resolver.discardCalls()).toBe(0);
    });
  });

  describe('warm', () => {
    it('instantiates the module and unpacks once per instance', () => {
      const { resolver } = newResolver();
      resolver.warm();
      const warmed = resolver.memoryBytes();
      expect(warmed).toBeGreaterThan(0);
      resolver.warm();
      expect(resolver.memoryBytes()).toBe(warmed);
    });

    it('is not needed to resolve', async () => {
      const { resolver } = newResolver();
      expect((await resolve(resolver, 'u1', 'flags/plain')).resolvedFlags).toHaveLength(1);
    });
  });

  it('reports metrics', async () => {
    const { resolver } = newResolver();
    await resolve(resolver, 'u1', 'flags/plain');
    expect(resolver.metrics()).toContain('confidence_');
    expect(resolver.memoryBytes()).toBeGreaterThan(0);
  });
});

describe('dedupeFilter', () => {
  it('admits a fingerprint once', () => {
    const seen = dedupeFilter(filterModule, 1);
    expect(seen(42n)).toBe(0);
    expect(seen(42n)).toBe(1);
    expect(seen(0n)).toBe(0);
    expect(seen(0n)).toBe(1);
  });

  it('rejects a bad page count', () => {
    expect(() => dedupeFilter(filterModule, 0)).toThrow(/positive integer/);
  });
});
