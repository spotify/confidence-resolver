import { describe, expect, it } from 'vitest';
import { WriteFlagLogsRequest } from '../proto/confidence/flags/wasm/v1/api';
import { DEFAULT_INGEST_URL, Shipper } from './shipper';

function newShipper(responses: (Response | Error | Promise<Response>)[], options: { maxPending?: number } = {}) {
  const calls: { url: string; headers: Headers; body: Uint8Array }[] = [];
  const failures: unknown[] = [];
  const sleeps: number[] = [];
  const shipper = new Shipper({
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
  return { shipper, calls, failures, sleeps };
}

describe('Shipper', () => {
  it('posts each batch with the host send time and its log token', async () => {
    const { shipper, calls, failures } = newShipper([]);
    const batch = WriteFlagLogsRequest.encode(WriteFlagLogsRequest.fromPartial({ telemetry: [{}] })).finish();
    const before = Date.now();
    await shipper.send(batch, 'tok-1');
    await shipper.send(batch, 'tok-2');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(DEFAULT_INGEST_URL);
    expect(calls.map(c => c.headers.get('Authorization'))).toEqual(['Bearer tok-1', 'Bearer tok-2']);
    expect(calls[0]?.headers.get('Content-Type')).toBe('application/x-protobuf');
    // The batch rides on the same WriteFlagLogsRequest as the send time (protobuf concatenation),
    // stamped at each attempt so ingestion can correct host clock skew.
    for (const call of calls) {
      const sent = WriteFlagLogsRequest.decode(call.body!);
      expect(sent.telemetry).toHaveLength(1); // the batch, merged with the stamp
      expect(sent.sendTime!.getTime()).toBeGreaterThanOrEqual(before);
      expect(sent.sendTime!.getTime()).toBeLessThanOrEqual(Date.now());
    }
    expect(failures).toEqual([]);
  });

  it('starts each delivery at once, independent of the others', async () => {
    let release!: (r: Response) => void;
    const slow = new Promise<Response>(r => (release = r));
    const { shipper, calls } = newShipper([slow, new Response(null)]);
    const first = shipper.send(new Uint8Array([1]), 't');
    const second = shipper.send(new Uint8Array([2]), 't');
    await second; // not stuck behind the first
    expect(calls.map(c => c.body[0])).toEqual([1, 2]);
    release(new Response(null));
    await first;
  });

  it('retries network errors, 408, 429 and 5xx with backoff', async () => {
    const { shipper, calls, failures, sleeps } = newShipper([new Error('reset'), new Response(null, { status: 503 })]);
    await shipper.send(new Uint8Array([1]), 't');
    expect(calls).toHaveLength(3);
    expect(sleeps).toEqual([250, 1000]);
    expect(failures).toEqual([]);
  });

  it('gives up after the last attempt, counts and reports it, without rejecting', async () => {
    const statuses = [500, 429, 408].map(status => new Response(null, { status }));
    const { shipper, calls, failures } = newShipper(statuses);
    await expect(shipper.send(new Uint8Array([1]), 't')).resolves.toBeUndefined();
    expect(calls).toHaveLength(3);
    expect(shipper.failedBatches()).toBe(1);
    expect(String(failures[0])).toMatch(/failed; dropping it/);
  });

  it('does not retry other statuses', async () => {
    const { shipper, calls, failures } = newShipper([new Response(null, { status: 401 })]);
    await shipper.send(new Uint8Array([1]), 't');
    expect(calls).toHaveLength(1);
    expect(String((failures[0] as Error).cause)).toMatch(/HTTP 401/);
  });

  it('drops and reports batches beyond maxPending without blocking', async () => {
    const { shipper, calls, failures } = newShipper([], { maxPending: 2 });
    const sent = [1, 2, 3].map(b => shipper.send(new Uint8Array([b]), 't'));
    expect(shipper.droppedBatches()).toBe(1);
    expect(String(failures[0])).toMatch(/queue full/);
    await Promise.all(sent);
    expect(calls.map(c => c.body[0])).toEqual([1, 2]);
    await shipper.send(new Uint8Array([4]), 't'); // room again once delivered
    expect(calls).toHaveLength(3);
  });

  it('close drains deliveries in flight, then drops new batches', async () => {
    let release!: (r: Response) => void;
    const { shipper, calls, failures } = newShipper([new Promise<Response>(r => (release = r))]);
    void shipper.send(new Uint8Array([1]), 't');
    const closing = shipper.close(1_000);
    release(new Response(null));
    await expect(closing).resolves.toBe(true);
    await shipper.send(new Uint8Array([2]), 't');
    expect(calls).toHaveLength(1);
    expect(shipper.droppedBatches()).toBe(1);
    expect(String(failures[0])).toMatch(/shipper closed/);
  });

  it('close gives up at its deadline', async () => {
    const { shipper } = newShipper([new Promise<Response>(() => {})]);
    void shipper.send(new Uint8Array([1]), 't');
    await expect(shipper.close(10)).resolves.toBe(false);
  });
});
