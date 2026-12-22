import { describe, expect, it } from 'vitest';
import { WriteFlagLogsRequest } from '../proto/confidence/flags/wasm/v1/api';
import { LogFlusher, type WaitUntil } from './flusher';
import { DEFAULT_INGEST_URL, IngestSink } from './ingest';

const flushMicrotasks = () => new Promise<void>(r => setTimeout(r, 0));

describe('LogFlusher', () => {
  /** A flusher on a manual clock: `sleep` only wakes on `tick`, which also advances `now`. */
  function newFlusher(options: { checkAfterMs?: number; maxAgeMs?: number } = {}) {
    let now = 0;
    const sleepers: { until: number; wake: () => void }[] = [];
    const flushes: WaitUntil[] = [];
    const failures: unknown[] = [];
    let failFlush = false;
    const flusher = new LogFlusher({
      flush: waitUntil => {
        if (failFlush) throw new Error('trap');
        flushes.push(waitUntil);
      },
      reportFailure: e => failures.push(e),
      checkAfterMs: 15_000,
      maxAgeMs: 60_000,
      ...options,
      now: () => now,
      sleep: ms => new Promise<void>(wake => sleepers.push({ until: now + ms, wake })),
    });
    /** Advances the clock to `t`, waking every sleeper due by then. */
    async function at(t: number) {
      now = t;
      for (const s of sleepers.filter(s => s.until <= t)) {
        sleepers.splice(sleepers.indexOf(s), 1);
        s.wake();
      }
      await flushMicrotasks();
    }
    /** A request at the current time, with its own waitUntil. */
    function request() {
      const held: Promise<unknown>[] = [];
      const waitUntil: WaitUntil = p => held.push(p);
      flusher.afterRequest(waitUntil);
      return { waitUntil, held };
    }
    return { flusher, at, request, flushes, failures, sleepers, failFlush: () => (failFlush = true) };
  }

  it('holds each request with its own check', () => {
    const { request, sleepers } = newFlusher();
    const a = request();
    const b = request();
    expect(a.held).toHaveLength(1);
    expect(b.held).toHaveLength(1);
    expect(a.held[0]).not.toBe(b.held[0]);
    expect(sleepers.map(s => s.until)).toEqual([15_000, 15_000]);
  });

  it('flushes in the last request, with that request', async () => {
    const { at, request, flushes } = newFlusher();
    request();
    await at(5_000);
    const last = request();
    await at(15_000);
    expect(flushes).toEqual([]); // the first request's check: a later one exists
    await at(20_000);
    expect(flushes).toEqual([last.waitUntil]);
  });

  it('flushes under steady traffic once the last flush is old enough', async () => {
    const { at, request, flushes } = newFlusher();
    const requests: { waitUntil: WaitUntil }[] = [];
    for (let t = 0; t <= 80_000; t += 5_000) {
      await at(t);
      requests.push(request()); // a request every 5 s: never the last at its check
    }
    // Checks at 15 s … 85 s. The one at 60 s is the first past maxAge; the next is 60 s later.
    expect(flushes).toEqual([requests[9]!.waitUntil]); // the request made at 45 s, checking at 60 s
    await at(95_000);
    expect(flushes).toHaveLength(2); // the request at 80 s is the last
  });

  it('reports a failing flush', async () => {
    const { at, request, failures, failFlush } = newFlusher();
    failFlush();
    request();
    await at(15_000);
    expect(String(failures[0])).toMatch(/flag-log flush failed/);
  });
});

describe('IngestSink', () => {
  function newSink(responses: (Response | Error | Promise<Response>)[], options: { maxPending?: number } = {}) {
    const calls: { url: string; headers: Headers; body: Uint8Array }[] = [];
    const failures: unknown[] = [];
    const sleeps: number[] = [];
    const sink = new IngestSink({
      logToken: 'tok',
      reportFailure: e => failures.push(e),
      sleep: async ms => void sleeps.push(ms),
      fetch: async (input, init) => {
        calls.push({ url: String(input), headers: new Headers(init?.headers), body: init?.body as Uint8Array });
        const next = await (responses.shift() ?? new Response(null));
        if (next instanceof Error) throw next;
        return next;
      },
      ...options,
    });
    return { sink, calls, failures, sleeps };
  }

  it('posts each batch with the host send time and the log token', async () => {
    const { sink, calls, failures } = newSink([]);
    const batch = WriteFlagLogsRequest.encode(WriteFlagLogsRequest.fromPartial({ telemetry: [{}] })).finish();
    const before = Date.now();
    await sink.send(batch);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(DEFAULT_INGEST_URL);
    expect(calls[0]?.headers.get('Authorization')).toBe('Bearer tok');
    expect(calls[0]?.headers.get('Content-Type')).toBe('application/x-protobuf');
    // The batch rides on the same WriteFlagLogsRequest as the send time (protobuf concatenation),
    // stamped at each attempt so ingestion can correct host clock skew.
    const sent = WriteFlagLogsRequest.decode(calls[0]!.body);
    expect(sent.telemetry).toHaveLength(1); // the batch, merged with the stamp
    expect(sent.sendTime!.getTime()).toBeGreaterThanOrEqual(before);
    expect(sent.sendTime!.getTime()).toBeLessThanOrEqual(Date.now());
    expect(failures).toEqual([]);
  });

  it('starts each delivery at once, independent of the others', async () => {
    let release!: (r: Response) => void;
    const slow = new Promise<Response>(r => (release = r));
    const { sink, calls } = newSink([slow, new Response(null)]);
    const first = sink.send(new Uint8Array([1]));
    const second = sink.send(new Uint8Array([2]));
    await second; // not stuck behind the first
    expect(calls.map(c => c.body[0])).toEqual([1, 2]);
    release(new Response(null));
    await first;
  });

  it('retries network errors, 408, 429 and 5xx with backoff', async () => {
    const { sink, calls, failures, sleeps } = newSink([new Error('reset'), new Response(null, { status: 503 })]);
    await sink.send(new Uint8Array([1]));
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([250, 1000]);
    expect(failures).toEqual([]);
  });

  it('gives up after the last attempt and reports it, without rejecting', async () => {
    const statuses = [500, 429, 408].map(status => new Response(null, { status }));
    const { sink, calls, failures } = newSink(statuses);
    await expect(sink.send(new Uint8Array([1]))).resolves.toBeUndefined();
    expect(calls).toHaveLength(3);
    expect(String(failures[0])).toMatch(/failed; dropping it/);
  });

  it('does not retry other statuses', async () => {
    const { sink, calls, failures } = newSink([new Response(null, { status: 401 })]);
    await sink.send(new Uint8Array([1]));
    expect(calls).toHaveLength(1);
    expect(String((failures[0] as Error).cause)).toMatch(/HTTP 401/);
  });

  it('drops and reports batches beyond maxPending without blocking', async () => {
    const { sink, calls, failures } = newSink([], { maxPending: 2 });
    const sent = [1, 2, 3].map(b => sink.send(new Uint8Array([b])));
    expect(sink.droppedBatches()).toBe(1);
    expect(String(failures[0])).toMatch(/queue full/);
    await Promise.all(sent);
    expect(calls.map(c => c.body[0])).toEqual([1, 2]);
    await sink.send(new Uint8Array([4])); // room again once delivered
    expect(calls).toHaveLength(3);
  });
});
