// Owns the fetcher, the shipper, the dedupe filters and the current module generation: loads the
// first module, swaps in new ones without dropping evaluations, and flushes logs (see scheduler.ts
// for when). The JS counterpart of the Go engine, single-threaded: no locks, but a resolve
// suspended in a materialization read holds its generation across an `await`, so a generation is
// retired only once its calls in flight have finished.

import { Fetcher, NotModified, TerminalError as CdnTerminalError } from '../cdn/fetcher';
import { dedupeFilterWasm } from '../host/assets/dedupe-filter';
import {
  ALWAYS_SEEN,
  APPLY_FILTER_PAGES,
  dedupeFilter,
  type Filter,
  NEVER_SEEN,
  SCHEMA_FILTER_PAGES,
} from '../host/filter';
import { InvalidModuleError } from '../host/module';
import { type Context, type MaterializationStore, Resolver } from '../host/resolver';
import { checkModule } from '../host/signatures';
import { Shipper } from '../ingest/shipper';
import type { ApplyFlagsRequest } from '../proto/confidence/flags/resolver/v1/api';
import type { ResolveFlagsRequest, ResolveFlagsResponse } from '../proto/confidence/flags/resolver/v1/types';
import type { EvaluateRequest, ResolutionDetails } from '../proto/confidence/flags/wasm/v1/api';
import { Scheduler } from './scheduler';

export type ExposureMode = 'DEDUPLICATED' | 'ALL' | 'NONE';

export interface Logger {
  warn(message: string, error?: unknown): void;
  error(message: string, error?: unknown): void;
}

export interface EngineConfig {
  clientSecret: string;
  /** 64 hex characters. */
  encryptionKey: string;
  /** Default DEDUPLICATED: the dedupe filter. ALL logs every exposure, NONE none. */
  exposureMode?: ExposureMode;
  /** Default 10 s. */
  pollIntervalMs?: number;
  /** Default 30 s. */
  flushIntervalMs?: number;
  /** Between startup attempts. Default 1 s. */
  retryIntervalMs?: number;
  /** Per module fetch. Default 30 s. */
  fetchTimeoutMs?: number;
  /** Called once a module installs after `start` gave up waiting for one. */
  onReady?: () => void;
  logger: Logger;
  /** For tests. */
  fetch?: typeof fetch;
  cdnUrl?: string;
  registrationUrl?: string;
  ingestUrl?: string;
}

/** A failure retrying won't fix: a malformed key, a rejected credential, an invalid module. */
export class TerminalError extends Error {
  override name = 'TerminalError';
}

/** No module is installed yet. */
export class NotReadyError extends Error {
  override name = 'NotReadyError';
}

export class ClosedError extends Error {
  override name = 'ClosedError';
  constructor() {
    super('provider is closed');
  }
}

interface Generation {
  resolver: Resolver;
  /** Calls in flight on this generation. */
  inFlight: number;
  /** Set once the generation is retired: runs when the last call in flight finishes. */
  onIdle?: () => void;
}

/** Collects the log deliveries a call starts, so the caller can await them. */
function collecting(): Context & { settled(): Promise<unknown> } {
  const deliveries: Promise<unknown>[] = [];
  return { waitUntil: p => void deliveries.push(p), settled: () => Promise.all(deliveries) };
}

export class Engine {
  private current: Generation | undefined;
  private closed = false;
  private notifyReady = false;
  private loading: Promise<void> | undefined;
  /** Retired generations waiting for their last call in flight; close waits for them. */
  private readonly retiring = new Set<Promise<void>>();
  private readonly applyFilter: Filter;
  private readonly schemaFilter: Filter;
  private readonly shipper: Shipper;
  private readonly scheduler: Scheduler;
  /** Where deliveries of ordinary calls go: nowhere, the shipper tracks them. */
  private readonly callContext: Context = { waitUntil: () => {} };

  private constructor(
    private readonly config: EngineConfig,
    private readonly fetcher: Fetcher,
  ) {
    const filterModule = new WebAssembly.Module(dedupeFilterWasm());
    this.applyFilter = {
      DEDUPLICATED: () => dedupeFilter(filterModule, APPLY_FILTER_PAGES),
      ALL: () => NEVER_SEEN,
      NONE: () => ALWAYS_SEEN,
    }[config.exposureMode ?? 'DEDUPLICATED']();
    this.schemaFilter = dedupeFilter(filterModule, SCHEMA_FILTER_PAGES);
    this.shipper = new Shipper({
      reportFailure: e => config.logger.warn('flag-log delivery', e),
      url: config.ingestUrl,
      fetch: config.fetch,
    });
    this.scheduler = new Scheduler({
      flush: () => this.flush(),
      poll: () =>
        this.load().catch(e => this.config.logger.warn('updating the flag module failed; keeping the current one', e)),
      reportFailure: e => config.logger.warn('scheduled task failed', e),
      pollIntervalMs: config.pollIntervalMs ?? 10_000,
      flushIntervalMs: config.flushIntervalMs ?? 30_000,
    });
  }

  /** Throws TerminalError if the encryption key is malformed. */
  static async create(config: EngineConfig): Promise<Engine> {
    let fetcher: Fetcher;
    try {
      fetcher = await Fetcher.create({
        clientSecret: config.clientSecret,
        encryptionKey: config.encryptionKey,
        cdnUrl: config.cdnUrl,
        registrationUrl: config.registrationUrl,
        fetch: config.fetch,
        timeoutMs: config.fetchTimeoutMs ?? 30_000,
      });
    } catch (error) {
      throw new TerminalError((error as Error).message);
    }
    return new Engine(config, fetcher);
  }

  /**
   * Installs the first module, retrying until `initTimeoutMs`, then starts the scheduler. Throws
   * TerminalError if loading can't succeed (nothing is polled then), or NotReadyError if no module
   * arrived in time: the engine keeps polling and calls `onReady` once one installs.
   */
  async start(initTimeoutMs: number): Promise<void> {
    const deadline = Date.now() + initTimeoutMs;
    const retryMs = this.config.retryIntervalMs ?? 1_000;
    for (;;) {
      try {
        await this.load();
        break;
      } catch (error) {
        if (error instanceof TerminalError || this.closed) throw error;
        if (Date.now() + retryMs > deadline) {
          this.notifyReady = true;
          this.scheduler.start();
          throw new NotReadyError(
            `no flag module within ${initTimeoutMs} ms (serving defaults, still polling): ${(error as Error).message}`,
            { cause: error },
          );
        }
        this.config.logger.warn('loading the flag module failed; retrying', error);
        await new Promise(r => setTimeout(r, retryMs));
      }
    }
    this.scheduler.start();
  }

  /** Resolves flags on the current module. */
  async resolve(request: ResolveFlagsRequest, store?: MaterializationStore): Promise<ResolveFlagsResponse> {
    const g = this.acquire();
    try {
      return await g.resolver.resolve(request, this.callContext, store);
    } finally {
      this.release(g);
    }
  }

  /** Resolves flags and evaluates `evaluations` against the result on the current module. */
  async evaluate(
    request: ResolveFlagsRequest,
    evaluations: EvaluateRequest[],
    store?: MaterializationStore,
  ): Promise<ResolutionDetails[]> {
    const g = this.acquire();
    try {
      return await g.resolver.evaluate(request, evaluations, this.callContext, store);
    } finally {
      this.release(g);
    }
  }

  /** Applies flags from a resolve token. */
  applyFlags(request: ApplyFlagsRequest): void {
    const g = this.acquire();
    try {
      g.resolver.applyFlags(request, this.callContext);
    } finally {
      this.release(g);
    }
  }

  /** Prometheus (or OpenMetrics) text of the current module, empty before the first one. */
  metrics(openMetrics = false): string {
    return this.current?.resolver.metrics(openMetrics) ?? '';
  }

  /**
   * Stops the scheduler, unpublishes the module, flushes its logs and drains the shipper, bounded by
   * `timeoutMs`. If a call is still in flight at the deadline (a slow materialization read), throws
   * and finishes the cleanup once it returns. New calls fail with ClosedError either way.
   */
  async close(timeoutMs: number): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const deadline = Date.now() + timeoutMs;
    this.scheduler.stop();
    const g = this.current;
    this.current = undefined;
    const current = new Promise<void>(resolve => {
      if (!g) return resolve();
      const finish = () => {
        const ctx = collecting();
        this.flushGeneration(g, ctx);
        void ctx.settled().then(() => resolve());
      };
      if (g.inFlight === 0) finish();
      else g.onIdle = finish;
    });
    // The shipper closes last: generations being retired still flush into it.
    const drained = Promise.all([current, ...this.retiring]);
    const remaining = () => Math.max(0, deadline - Date.now());
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = await Promise.race([
      drained.then(() => false),
      new Promise<true>(r => (timer = setTimeout(() => r(true), remaining()))),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      void drained.then(() => this.shipper.close(30_000));
      throw new Error(`calls still in flight after ${timeoutMs} ms; their logs ship when they finish`);
    }
    if (!(await this.shipper.close(remaining()))) {
      this.config.logger.warn(`flag-log deliveries still in flight after ${timeoutMs} ms`);
    }
  }

  /** Fetches the module and installs it if it changed. Concurrent calls share one load. */
  private load(): Promise<void> {
    this.loading ??= this.fetchAndInstall().finally(() => (this.loading = undefined));
    return this.loading;
  }

  private async fetchAndInstall(): Promise<void> {
    let module;
    try {
      module = await this.fetcher.fetch();
    } catch (error) {
      if (error instanceof NotModified) return;
      if (error instanceof CdnTerminalError) throw new TerminalError(error.message, { cause: error });
      throw error;
    }
    if (this.closed) return;
    let resolver: Resolver;
    try {
      checkModule(module.wasm);
      const compiled = await WebAssembly.compile(module.wasm as Uint8Array<ArrayBuffer>);
      const { logToken } = module;
      resolver = new Resolver({
        module: compiled,
        applyFilter: this.applyFilter,
        schemaFilter: this.schemaFilter,
        writeLogs: bytes => this.shipper.send(bytes, logToken),
        reportFailure: e => this.config.logger.warn('flag-module host callback failed', e),
        onPoison: e =>
          this.config.logger.error(
            'flag module trapped; its buffered flag logs are lost, the next call starts afresh',
            e,
          ),
      });
      resolver.warm();
    } catch (error) {
      // The same bytes fail the same way: rejected until a new module is published.
      if (error instanceof InvalidModuleError || error instanceof WebAssembly.CompileError) {
        throw new TerminalError(`invalid flag module: ${(error as Error).message}`, { cause: error });
      }
      throw new Error('installing the flag module failed', { cause: error });
    }
    if (this.closed) return;
    const old = this.current;
    this.current = { resolver, inFlight: 0 };
    this.fetcher.accept(module.etag);
    if (old) await this.retire(old);
    else if (this.notifyReady) {
      this.notifyReady = false;
      this.config.onReady?.();
    }
  }

  /**
   * Flushes a generation that is no longer published, once its calls in flight finish. Resolves
   * when the flush's deliveries settle if it ran at once (the epoch awaits them); a flush deferred
   * to the last call hands them to that call's request.
   */
  private async retire(g: Generation): Promise<void> {
    if (g.inFlight > 0) {
      const flushed: Promise<void> = new Promise<void>(resolve => {
        g.onIdle = () => {
          this.flushGeneration(g, this.callContext);
          resolve();
        };
      }).finally(() => this.retiring.delete(flushed));
      this.retiring.add(flushed);
      return;
    }
    const ctx = collecting();
    this.flushGeneration(g, ctx);
    await ctx.settled();
  }

  private flushGeneration(g: Generation, ctx: Context): void {
    try {
      g.resolver.flushLogs(ctx);
    } catch (error) {
      this.config.logger.warn('flushing a retired flag module failed', error);
    }
  }

  /** Flushes the current module's logs; resolves when the deliveries settle. */
  private async flush(): Promise<void> {
    const g = this.current;
    if (!g) return;
    const ctx = collecting();
    g.resolver.flushLogs(ctx);
    await ctx.settled();
  }

  private acquire(): Generation {
    const g = this.current;
    if (!g) throw this.closed ? new ClosedError() : new NotReadyError('no flag module installed yet');
    g.inFlight++;
    return g;
  }

  private release(g: Generation): void {
    if (--g.inFlight === 0 && g.onIdle) {
      const onIdle = g.onIdle;
      g.onIdle = undefined;
      onIdle();
    }
  }
}
