// Decides when an isolate ships its buffered flag logs.
//
// Workers have no timers between requests and no shutdown hook, and background work belongs to the
// request that started it: it runs while that request's `waitUntil` holds it, for up to ~30 s after
// the response. So nothing here is shared between requests. Each request schedules its own check
// `checkAfterMs` later, in its own `waitUntil`, and flushes then if
//
// - it is the last request so far (none arrived after it): traffic may have stopped, and this is the
//   last chance to ship before the isolate goes quiet; or
// - the last flush was at least `maxAgeMs` ago: under steady traffic logs still ship regularly.
//
// The flush and its deliveries run inside the checking request, which still has
// ~30 s − `checkAfterMs` of budget. Intervals are irregular; logs wait at most about
// `maxAgeMs + checkAfterMs` under traffic and `checkAfterMs` after the last request. The module also
// ships on its own 256 KiB high-water mark during resolves, delivered by that resolve's request.
//
// At risk on eviction: what the module has buffered plus undelivered batches. Cloudflare gives no
// warning, so it is lost silently.

export type WaitUntil = (promise: Promise<unknown>) => void;

export const DEFAULT_CHECK_AFTER_MS = 15_000;
export const DEFAULT_MAX_AGE_MS = 60_000;

export interface FlusherOptions {
  /**
   * Asks the module to emit its buffered logs (Resolver.flushLogs), delivering them under the
   * checking request's `waitUntil`.
   */
  flush(waitUntil: WaitUntil): void;
  reportFailure(error: unknown): void;
  /** How long after a request its check runs. Leave room under the ~30 s budget for delivery. */
  checkAfterMs?: number;
  /** Flush at least this often while traffic continues. */
  maxAgeMs?: number;
  /** For tests. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export class LogFlusher {
  private lastRequest = 0; // sequence number of the newest request
  private lastFlush: number;

  constructor(private readonly options: FlusherOptions) {
    this.lastFlush = this.now();
  }

  /** Call on every request: schedules that request's own check in its `waitUntil`. */
  afterRequest(waitUntil: WaitUntil): void {
    const request = ++this.lastRequest;
    waitUntil(this.check(request, waitUntil));
  }

  private async check(request: number, waitUntil: WaitUntil): Promise<void> {
    const { checkAfterMs = DEFAULT_CHECK_AFTER_MS, maxAgeMs = DEFAULT_MAX_AGE_MS } = this.options;
    const sleep = this.options.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
    await sleep(checkAfterMs);
    const last = request === this.lastRequest;
    const stale = this.now() - this.lastFlush >= maxAgeMs;
    if (!last && !stale) return;
    this.lastFlush = this.now();
    try {
      this.options.flush(waitUntil);
    } catch (error) {
      this.options.reportFailure(new Error('flag-log flush failed', { cause: error }));
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}
