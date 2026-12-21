// Runs a single-threaded flag module: the Worker's counterpart of the Go and Java host Resolvers.
//
// There is one module instance per isolate, created lazily. JavaScript runs one module call at a
// time per isolate, so there is no instance pool, but a resolve suspended for materializations
// interleaves with other requests across its `await`. A trap poisons the instance; the Resolver drops
// it and creates a new one on the next call, keeping the filters (and so their dedup history).
//
// Contract: state-to-wasm MEMORY.md. Slices are i64 values, `len << 32 | ptr`.

import { ApplyFlagsRequest } from '../proto/confidence/flags/resolver/v1/api';
import { ResolveFlagsRequest, type ResolveFlagsResponse } from '../proto/confidence/flags/resolver/v1/types';
import {
  Materialization,
  type Materialization_Record,
  ResolveProcessResponse,
  ResolveProcessResponse_Error_Code,
  TrackRequest,
  WriteLogsPayload,
} from '../proto/confidence/flags/wasm/v1/api';
import type { Filter } from './filter';
import { type OptionalExport, type RequiredExport, validateModule } from './module';

/** The storage boundary for suspended resolves, as the Go and Java hosts' MaterializationStore. */
export interface MaterializationStore {
  /** Answers the requested records. Omitted records are absent. */
  read(requested: Materialization_Record[]): Promise<Materialization_Record[]>;
  /**
   * Stores assignments the module produced. Fire and forget, as the Go and Java adapters: the
   * resolve doesn't wait for it, and the store reports its own failures.
   */
  write(assignments: Materialization_Record[]): void;
}

export interface HostConfig {
  /** A single-threaded flag module, bundled with the Worker. */
  module: WebAssembly.Module;
  applyFilter: Filter;
  schemaFilter: Filter;
  /**
   * Receives each serialized `WriteFlagLogsRequest` the module emits, and may return its delivery,
   * which is passed to the `waitUntil` of the request whose call emitted it. Called inside a module
   * call: it must not block or call back into the Resolver. The bytes are owned by the receiver.
   */
  writeLogs(request: Uint8Array): Promise<unknown> | void;
  /** Receives errors raised inside host callbacks. */
  reportFailure(error: unknown): void;
  /**
   * Called with the error when a module call traps. The instance is dropped (its buffered logs are
   * lost) and the next call creates a new one.
   */
  onPoison(error: PoisonedError): void;
  /** Milliseconds since the epoch. Defaults to `Date.now`. */
  now?: () => number;
  /**
   * Awaited before a resolve's latency is measured. Workers freeze the clock during synchronous
   * work; `scheduler.wait(0)` lets it catch up.
   */
  settleClock?: () => Promise<void>;
}

/**
 * The request a call runs for, as the Worker's ExecutionContext. Background work in a Worker
 * belongs to one request, so log deliveries a call triggers are handed to that request.
 */
export interface Context {
  waitUntil(promise: Promise<unknown>): void;
}

/** A resolve the module rejected (`ResolveProcessResponse.Error`). */
export class ResolveError extends Error {
  constructor(
    readonly code: ResolveProcessResponse_Error_Code,
    message: string,
  ) {
    super(message);
    this.name = 'ResolveError';
  }
}

/** A track request the module rejected (its status codes 1, 5 and 6). */
export class TrackRejectedError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'TrackRejectedError';
  }
}

/** The module's memory is exhausted: `alloc` returned 0 for a non-empty request. */
export class AllocError extends Error {
  constructor(size: number) {
    super(`module allocation of ${size} bytes failed`);
    this.name = 'AllocError';
  }
}

/** A module call trapped, or a call needed an instance that a trap has since dropped. */
export class PoisonedError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'PoisonedError';
  }
}

const UNKNOWN_CLIENT = 4;

/** Track's status codes beyond 0 (ok) and UNKNOWN_CLIENT, which maps to ResolveError. */
const TRACK_STATUSES: Record<number, string> = {
  1: 'invalid request',
  5: 'out of memory',
  6: 'too large',
};

/** A null slice: resuming with it finishes a resolve without materializations. */
const NULL_SLICE = 0n;

export class Resolver {
  private current: Instance | undefined;
  private discards = 0;

  constructor(private readonly config: HostConfig) {
    validateModule(config.module);
  }

  /**
   * Resolves flags. If the module suspends for materializations, reads them from `store` and
   * resumes; hands the assignments it produced to `store`; reports the latency to the module.
   *
   * Without a store, or if the store read fails, the process is resumed with a null slice: flags
   * that need materializations resolve as `MATERIALIZATION_NOT_SUPPORTED`, the others normally,
   * and nothing is written, so a store outage can't overwrite assignments. Every path that doesn't
   * resume a suspended process discards it, exactly once.
   */
  async resolve(
    request: ResolveFlagsRequest,
    ctx: Context,
    store?: MaterializationStore,
  ): Promise<ResolveFlagsResponse> {
    const now = this.config.now ?? Date.now;
    const started = now();
    const bytes = ResolveFlagsRequest.encode(request).finish();
    const instance = this.instance();
    let outcome = instance.within(ctx, () =>
      instance.outcome(instance.call(e => e.resolve_process_start(instance.write(bytes)))),
    );

    if (outcome.kind === 'suspended') {
      const { processId } = outcome;
      // From here this call owns the process: every path that doesn't resume it discards it.
      let records: Materialization_Record[] | undefined;
      if (store) {
        try {
          records = await store.read(outcome.reads);
        } catch (error) {
          this.config.reportFailure(
            new Error('materialization read failed; resolving without materializations', { cause: error }),
          );
        }
      }
      if (instance !== this.current) {
        // A trap during the read replaced the instance; the process died with its memory.
        throw new PoisonedError('module instance trapped while the resolve was suspended');
      }
      outcome = instance.within(ctx, () => {
        let arg = NULL_SLICE;
        if (records) {
          try {
            arg = instance.write(Materialization.encode({ records }).finish());
          } catch (error) {
            this.discard(instance, processId);
            throw error;
          }
        }
        const resumed = instance.outcome(instance.call(e => e.resolve_process_resume(processId, arg)));
        if (resumed.kind === 'suspended') {
          this.discard(instance, resumed.processId);
          throw new Error('resolve suspended again after resume');
        }
        return resumed;
      });
    }

    const observe = instance.optional('observe_client_resolve_latency');
    if (observe && this.config.settleClock) await this.config.settleClock();
    if (observe && instance === this.current) {
      const micros = BigInt(Math.max(0, Math.round((now() - started) * 1000)));
      const { clientIndex } = outcome;
      instance.within(ctx, () => instance.call(() => observe(clientIndex, micros)));
    }
    if (store && outcome.writes.length > 0) {
      try {
        store.write(outcome.writes);
      } catch (error) {
        this.config.reportFailure(new Error('materialization write failed', { cause: error }));
      }
    }
    return outcome.response;
  }

  /** Applies flags from a (decrypted) resolve token. */
  applyFlags(request: ApplyFlagsRequest, ctx: Context): void {
    const bytes = ApplyFlagsRequest.encode(request).finish();
    const instance = this.instance();
    const status = instance.within(ctx, () => instance.call(e => e.apply_flags(instance.write(bytes)))) as number;
    if (status === UNKNOWN_CLIENT) {
      throw new ResolveError(ResolveProcessResponse_Error_Code.UNAUTHENTICATED, 'client secret matches no client');
    }
    if (status !== 0) throw new Error(`apply_flags failed with status ${status}`);
  }

  /**
   * Tracks custom events: the module stores them in its log region, and they are delivered with
   * the flag logs through `write_logs`, sharing its high-water flush. A request without events is
   * a no-op.
   */
  track(request: TrackRequest, ctx: Context): void {
    const bytes = TrackRequest.encode(request).finish();
    const instance = this.instance();
    const status = instance.within(ctx, () => instance.call(e => e.track(instance.write(bytes)))) as number;
    if (status === UNKNOWN_CLIENT) {
      throw new ResolveError(ResolveProcessResponse_Error_Code.UNAUTHENTICATED, 'client secret matches no client');
    }
    if (status !== 0) {
      throw new TrackRejectedError(
        status,
        `track failed with status ${status} (${TRACK_STATUSES[status] ?? 'unknown'})`,
      );
    }
  }

  /** Asks the module to emit its buffered logs through `writeLogs`. A no-op without an instance. */
  flushLogs(ctx: Context): void {
    const instance = this.current;
    instance?.within(ctx, () => instance.call(e => e.flush_logs()));
  }

  /** Prometheus (or OpenMetrics) text, empty if unsupported. */
  metrics(openMetrics = false): string {
    const instance = this.instance();
    const snapshot = instance.optional('metrics_snapshot');
    if (!snapshot) return '';
    return new TextDecoder().decode(instance.take(instance.call(() => snapshot(openMetrics ? 1 : 0)) as bigint));
  }

  /**
   * Instantiates the module if needed and unpacks every segment bitset (as Go's `Warm`), so the
   * instance holds its full working set. Resolves otherwise unpack lazily: a Worker isolate is
   * short-lived and rarely needs every segment, so this is for verifying a deployment, not for
   * serving. Throws if the module fails to instantiate or traps.
   */
  warm(): void {
    this.instance().warm();
  }

  /** Bytes of linear memory the current instance holds (0 without one). */
  memoryBytes(): number {
    return this.current?.memory.buffer.byteLength ?? 0;
  }

  /** Suspended processes discarded so far, for tests (as Java's `discardCalls`). */
  discardCalls(): number {
    return this.discards;
  }

  private instance(): Instance {
    this.current ??= new Instance(this.config, poisoned => {
      if (this.current === poisoned) this.current = undefined;
    });
    return this.current;
  }

  // Discards on the instance that owns the process. Skipped if a trap dropped it: the process died
  // with its memory. A discard that traps is reported through onPoison, not thrown over the error
  // that caused the discard.
  private discard(instance: Instance, processId: number): void {
    if (instance !== this.current) return;
    this.discards++;
    try {
      instance.call(e => e.resolve_process_discard(processId));
    } catch (error) {
      if (!(error instanceof PoisonedError)) this.config.reportFailure(error);
    }
  }
}

type Exports = { memory: WebAssembly.Memory } & Record<RequiredExport, (...args: any[]) => any> &
  Partial<Record<OptionalExport, (...args: any[]) => any>>;

type Outcome =
  | { kind: 'resolved'; response: ResolveFlagsResponse; writes: Materialization_Record[]; clientIndex: number }
  | { kind: 'suspended'; processId: number; reads: Materialization_Record[] };

/** One instantiation of the module, with its private memory. */
class Instance {
  private readonly exports: Exports;
  private poisoned = false;
  private warmed = false;
  private context: Context | undefined;

  constructor(
    private readonly config: HostConfig,
    private readonly dropped: (instance: Instance) => void,
  ) {
    const now = config.now ?? Date.now;
    let exports: Exports | undefined;
    const instance = new WebAssembly.Instance(config.module, {
      env: {
        current_time: () => BigInt(Math.floor(now())),
        random_seed: () => crypto.getRandomValues(new BigUint64Array(1))[0]!,
        write_logs: (payload: bigint) => this.writeLogs(exports, payload),
      },
      apply_filter: { seen: config.applyFilter },
      schema_filter: { seen: config.schemaFilter },
    });
    exports = instance.exports as unknown as Exports;
    this.exports = exports;
  }

  /** Unpacks every segment bitset, once per instance. */
  warm(): void {
    if (this.warmed) return;
    const unpack = this.optional('unpack_bitsets');
    if (unpack) this.call(() => unpack());
    this.warmed = true;
  }

  get memory(): WebAssembly.Memory {
    return this.exports.memory;
  }

  optional(name: OptionalExport): ((...args: any[]) => any) | undefined {
    return this.exports[name];
  }

  /** Runs `fn` (synchronous module calls) for the request `ctx`: deliveries it triggers go to it. */
  within<T>(ctx: Context, fn: () => T): T {
    const outer = this.context;
    this.context = ctx;
    try {
      return fn();
    } finally {
      this.context = outer;
    }
  }

  /** Runs a module call. A trap poisons this instance: it is dropped and never entered again. */
  call<T>(fn: (exports: Exports) => T): T {
    if (this.poisoned) throw new PoisonedError('module instance is poisoned');
    try {
      return fn(this.exports);
    } catch (error) {
      if (!(error instanceof WebAssembly.RuntimeError)) throw error;
      this.poisoned = true;
      this.dropped(this);
      const poisoned = new PoisonedError(`flag module trapped: ${error.message}`, error);
      this.config.onPoison(poisoned);
      throw poisoned;
    }
  }

  /** Copies bytes into a fresh module allocation; the module consumes it. */
  write(bytes: Uint8Array): bigint {
    const ptr = this.call(e => e.alloc(bytes.length)) as number;
    if (ptr === 0) throw new AllocError(bytes.length);
    new Uint8Array(this.exports.memory.buffer, ptr, bytes.length).set(bytes);
    return (BigInt(bytes.length) << 32n) | BigInt(ptr);
  }

  /** Copies a slice the module returned out of its memory, then frees it. */
  take(slice: bigint): Uint8Array {
    const [ptr, len] = unslice(slice);
    if (ptr === 0) throw new Error('module returned a null slice');
    try {
      return this.read(ptr, len).slice();
    } finally {
      this.call(e => e.free(ptr));
    }
  }

  /** Decodes and frees a process envelope. A rejected resolve throws ResolveError. */
  outcome(envelope: bigint): Outcome {
    const { resolved, suspended, error } = ResolveProcessResponse.decode(this.take(envelope));
    if (resolved) {
      if (!resolved.response) throw new Error('resolved process response without a response');
      return {
        kind: 'resolved',
        response: resolved.response,
        writes: resolved.materializationToWrite,
        clientIndex: resolved.clientIndex,
      };
    }
    if (suspended) {
      return { kind: 'suspended', processId: suspended.processId, reads: suspended.materializationToRead };
    }
    if (error) throw new ResolveError(error.code, error.message);
    throw new Error('empty process response');
  }

  private read(ptr: number, len: number): Uint8Array {
    const buffer = this.exports.memory.buffer;
    if (ptr + len > buffer.byteLength) throw new Error(`slice ${ptr}+${len} out of bounds`);
    return new Uint8Array(buffer, ptr, len);
  }

  // env.write_logs: copy the payload's parts into one owned buffer, hand it off, then ack. Failures
  // are reported, never thrown into the module.
  private writeLogs(exports: Exports | undefined, payload: bigint): void {
    if (!exports) {
      this.config.reportFailure(new Error('write_logs called during instantiation'));
      return;
    }
    try {
      const [ptr, len] = unslice(payload);
      const { parts } = WriteLogsPayload.decode(this.read(ptr, len));
      const views = parts.map(part => this.read(...unslice(part)));
      const out = new Uint8Array(views.reduce((n, v) => n + v.length, 0));
      let offset = 0;
      for (const view of views) {
        out.set(view, offset);
        offset += view.length;
      }
      const delivery = this.config.writeLogs(out);
      if (delivery) {
        if (this.context) this.context.waitUntil(delivery);
        else this.config.reportFailure(new Error('flag logs emitted outside a request; delivery not awaited'));
      }
    } catch (error) {
      this.config.reportFailure(new Error('write_logs failed', { cause: error }));
    } finally {
      exports.ack_logs(payload);
    }
  }
}

function unslice(slice: bigint): [ptr: number, len: number] {
  const u = BigInt.asUintN(64, slice);
  return [Number(u & 0xffffffffn), Number(u >> 32n)];
}
