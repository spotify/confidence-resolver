// Ships the module's flag logs to Confidence ingestion: each WriteFlagLogsRequest verbatim, as
// protobuf, with the log token of the generation that emitted it, and — if the primary endpoint
// gives up on a retryable failure — the same request retried against the Cloudflare ingestor,
// authenticated with the same log token. Copied from confidence-cloudflare-resolver/worker/logs/ingest.ts; the fallback is a
// provider-side addition not present in the Worker's sink. Each batch
// is delivered on its own, starting at once, so on serverless platforms its delivery can be handed
// to the `waitUntil` of the request whose module call emitted it. Instead of a queue drained by a
// worker (Go, Java), the bound is on deliveries in flight: beyond it, batches are dropped and
// counted. Batches may arrive out of order; each WriteFlagLogsRequest stands alone.
//
// Differences from the Worker's sink: the log token is passed per batch (a new generation may carry
// a new one), deliveries that fail are counted, and `close` drains what is in flight.

export const DEFAULT_INGEST_URL = 'https://ingestion.confidence.dev/v1/flagLogs:write';

export const DEFAULT_FALLBACK_INGEST_URL =
  'https://epx-flags-logs.experimentation-platform.workers.dev/v1/flagLogs:ingest';

export interface ShipperOptions {
  /** Receives dropped and undeliverable batches. */
  reportFailure(error: unknown): void;
  /** Deliveries in flight before new batches are dropped. Default 32 (≤ 16 MiB). */
  maxPending?: number;
  /** Attempts per destination, retrying network errors, 408, 429 and 5xx. Default 3. */
  maxAttempts?: number;
  /** Timeout per attempt. Default 5 s. */
  attemptTimeoutMs?: number;
  /** Backoff before attempt n+1: retryBaseMs × 4ⁿ⁻¹. Default 250 ms (250, 1000). */
  retryBaseMs?: number;
  /** For tests. */
  url?: string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** For tests. */
  fallbackUrl?: string;
}

/** One delivery attempt's destination: where to post, how to authenticate, what. */
interface Target {
  url: string;
  auth: string;
  body: Uint8Array;
}

export class Shipper {
  private readonly inFlight = new Set<Promise<void>>();
  private dropped = 0;
  private failed = 0;
  private closed = false;

  constructor(private readonly options: ShipperOptions) {}

  /**
   * Starts delivering a batch and returns its delivery, which never rejects: failures are
   * reported and counted. Never blocks (it runs inside a module call). Beyond `maxPending`
   * deliveries in flight, or after `close`, the batch is dropped, counted and reported.
   */
  send(batch: Uint8Array, logToken: string): Promise<void> {
    if (this.closed || this.inFlight.size >= (this.options.maxPending ?? 32)) {
      this.dropped++;
      const why = this.closed ? 'shipper closed' : 'flag-log queue full';
      this.options.reportFailure(
        new Error(`${why}: dropped a batch of ${batch.length} bytes (${this.dropped} dropped so far)`),
      );
      return Promise.resolve();
    }
    const delivery: Promise<void> = this.deliver(batch, logToken)
      .catch((error: unknown) => {
        this.failed++;
        this.options.reportFailure(error);
      })
      .finally(() => this.inFlight.delete(delivery));
    this.inFlight.add(delivery);
    return delivery;
  }

  /** Batches never sent because too many deliveries were in flight or the shipper was closed. */
  droppedBatches(): number {
    return this.dropped;
  }

  /** Batches sent but not delivered (after retries, or a status that isn't retried). */
  failedBatches(): number {
    return this.failed;
  }

  /**
   * Stops accepting batches and waits for those in flight, at most `timeoutMs`. Resolves true if
   * all were settled in time; deliveries still running afterwards finish (or fail) on their own.
   */
  async close(timeoutMs: number): Promise<boolean> {
    this.closed = true;
    if (this.inFlight.size === 0) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<false>(resolve => (timer = setTimeout(() => resolve(false), timeoutMs)));
    try {
      return await Promise.race([Promise.all(this.inFlight).then(() => true), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async deliver(batch: Uint8Array, logToken: string): Promise<void> {
    const causes: unknown[] = [];
    for (const target of this.targets(batch, logToken)) {
      const outcome = await this.deliverTarget(target);
      if (outcome === undefined) return; // some destination accepted it
      causes.push(outcome.error);
      // A non-retryable status means the batch or token is bad, not that the host is down:
      // resending it elsewhere does not help.
      if (!outcome.retryable) break;
    }
    // Every destination failed: keep each one's reason, so a primary rejection
    // is not hidden behind the fallback's.
    throw new AggregateError(causes, `flag-log delivery of ${batch.length} bytes failed; dropping it`);
  }

  /**
   * The primary ingestion endpoint, then the Cloudflare ingestor: the same request, authenticated
   * with the same log token, to the same account the token names.
   */
  private *targets(batch: Uint8Array, logToken: string): Generator<Target> {
    yield { url: this.options.url ?? DEFAULT_INGEST_URL, auth: `Bearer ${logToken}`, body: batch };
    yield {
      url: this.options.fallbackUrl ?? DEFAULT_FALLBACK_INGEST_URL,
      auth: `Bearer ${logToken}`,
      body: batch,
    };
  }

  /** Retries one destination. Returns undefined on success, the last error and whether it
   *  represents a retryable failure (network errors, timeouts, 408, 429, 5xx) otherwise. */
  private async deliverTarget(target: Target): Promise<{ error: unknown; retryable: boolean } | undefined> {
    const { maxAttempts = 3, retryBaseMs = 250 } = this.options;
    const sleep = this.options.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
    let last: unknown;
    let lastRetryable = true;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) await sleep(retryBaseMs * 4 ** (attempt - 2));
      try {
        const response = await this.post(target);
        if (response.ok) {
          await response.body?.cancel();
          return undefined;
        }
        await response.body?.cancel();
        last = new Error(`flag-log delivery: HTTP ${response.status}`);
        lastRetryable = retryable(response.status);
        if (!lastRetryable) break;
      } catch (error) {
        last = error ?? new Error('flag-log delivery: fetch rejected without a reason');
      }
    }
    return { error: last, retryable: lastRetryable };
  }

  private post(target: Target): Promise<Response> {
    const doFetch = this.options.fetch ?? ((input, init) => fetch(input, init));
    return doFetch(target.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-protobuf', Authorization: target.auth },
      body: target.body as Uint8Array<ArrayBuffer>,
      signal: AbortSignal.timeout(this.options.attemptTimeoutMs ?? 5_000),
    });
  }
}

function retryable(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}
