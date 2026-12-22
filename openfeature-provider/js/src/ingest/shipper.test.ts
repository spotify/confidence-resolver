import { describe, expect, it } from 'vitest';
import { IngestFlagLogsRequest } from '../proto/confidence/flags/resolver/v1/internal_api';
import { DEFAULT_FALLBACK_INGEST_URL, DEFAULT_INGEST_URL, Shipper } from './shipper';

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
  it('posts each batch verbatim with its log token', async () => {
    const { shipper, calls, failures } = newShipper([]);
    const batch = new Uint8Array([1, 2, 3]);
    await shipper.send(batch, 'tok-1');
    await shipper.send(batch, 'tok-2');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.url).toBe(DEFAULT_INGEST_URL);
    expect(calls.map(c => c.headers.get('Authorization'))).toEqual(['Bearer tok-1', 'Bearer tok-2']);
    expect(calls[0]?.headers.get('Content-Type')).toBe('application/x-protobuf');
    expect(calls[0]?.body).toBe(batch);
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

  describe('with the Cloudflare ingestor fallback configured', () => {
    /** Primary and fallback responses, each list served in order per destination. */
    /** A bare Ed25519 JWT whose signed `sub` claim names the account, as the compiler issues. */
    function fakeLogToken(account: string): string {
      const payload = btoa(JSON.stringify({ sub: account, scope: 'logs:write' }))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      return `eyJhbGciOiJFZDI1NTE5IiwidHlwIjoiSldUIn0.${payload}.c2lnbmF0dXJl`;
    }

    function newTwoDestShipper(
      primaryResponses: (Response | Error)[],
      fallbackResponses: (Response | Error)[],
      token = fakeLogToken('acc-1'),
    ) {
      const primaryCalls: { url: string; headers: Headers; body: Uint8Array }[] = [];
      const fallbackCalls: { url: string; headers: Headers; body: Uint8Array }[] = [];
      const failures: unknown[] = [];
      const sleeps: number[] = [];
      const shipper = new Shipper({
        reportFailure: e => failures.push(e),
        sleep: async ms => void sleeps.push(ms),
        clientSecret: 's3cret',
        fetch: async (input, init) => {
          const call = {
            url: String(input),
            headers: new Headers(init?.headers),
            body: init?.body as Uint8Array,
          };
          const isFallback = call.url === DEFAULT_FALLBACK_INGEST_URL;
          (isFallback ? fallbackCalls : primaryCalls).push(call);
          const source = isFallback ? fallbackResponses : primaryResponses;
          const next = await (source.shift() ?? new Response(null));
          if (next instanceof Error) throw next;
          return next;
        },
      });
      return { shipper, primaryCalls, fallbackCalls, failures, sleeps, token };
    }

    it('tries both destinations and reports failure when fetch rejects without a reason', async () => {
      const calls: string[] = [];
      const failures: unknown[] = [];
      const shipper = new Shipper({
        clientSecret: 'test',
        maxAttempts: 1,
        reportFailure: error => failures.push(error),
        fetch: input => {
          calls.push(String(input));
          return Promise.reject();
        },
      });
      await shipper.send(new Uint8Array([1]), fakeLogToken('acc-1'));
      expect(calls).toEqual([DEFAULT_INGEST_URL, DEFAULT_FALLBACK_INGEST_URL]);
      expect(failures).toHaveLength(1);
      expect(shipper.failedBatches()).toBe(1);
    });

    it('retries the fallback after the primary exhausts its retries', async () => {
      const { shipper, primaryCalls, fallbackCalls, failures, token } = newTwoDestShipper(
        [new Response(null, { status: 503 }), new Response(null, { status: 503 }), new Response(null, { status: 503 })],
        [],
      );
      const batch = new Uint8Array([7, 8, 9]);
      await shipper.send(batch, token);
      expect(primaryCalls).toHaveLength(3);
      expect(fallbackCalls).toHaveLength(1);
      expect(fallbackCalls[0]?.url).toBe(DEFAULT_FALLBACK_INGEST_URL);
      expect(fallbackCalls[0]?.headers.get('Authorization')).toBe('ClientSecret s3cret');
      const wrapped = IngestFlagLogsRequest.decode(fallbackCalls[0]?.body);
      expect(wrapped.accountId).toBe('acc-1');
      expect(wrapped.batch).toEqual(batch);
      expect(failures).toEqual([]);
    });

    it('retries the fallback with the same backoff', async () => {
      const { shipper, fallbackCalls, failures, sleeps, token } = newTwoDestShipper(
        [new Response(null, { status: 503 }), new Response(null, { status: 503 }), new Response(null, { status: 503 })],
        [new Response(null, { status: 503 }), new Response(null, { status: 503 })],
      );
      await shipper.send(new Uint8Array([1]), token);
      expect(fallbackCalls).toHaveLength(3);
      expect(sleeps).toEqual([250, 1000, 250, 1000]);
      expect(failures).toEqual([]);
    });

    it('falls back even when the primary rejects without a retryable status', async () => {
      const { shipper, primaryCalls, fallbackCalls, failures, token } = newTwoDestShipper(
        [new Response(null, { status: 401 })],
        [],
      );
      await shipper.send(new Uint8Array([1]), token);
      expect(primaryCalls).toHaveLength(1);
      expect(fallbackCalls).toHaveLength(1);
      expect(failures).toEqual([]);
    });

    it('counts a batch once when both destinations fail', async () => {
      const { shipper, primaryCalls, fallbackCalls, failures, token } = newTwoDestShipper(
        [new Response(null, { status: 503 }), new Response(null, { status: 503 }), new Response(null, { status: 503 })],
        [new Response(null, { status: 503 }), new Response(null, { status: 503 }), new Response(null, { status: 503 })],
      );
      await shipper.send(new Uint8Array([1]), token);
      expect(primaryCalls).toHaveLength(3);
      expect(fallbackCalls).toHaveLength(3);
      expect(shipper.failedBatches()).toBe(1);
      expect(failures).toHaveLength(1);
      // Both destinations' reasons are kept: the primary's is not hidden behind the fallback's.
      const causes = (failures[0] as AggregateError).errors.map(e => String(e));
      expect(causes).toHaveLength(2);
      expect(causes.every(cause => cause.includes('HTTP 503'))).toBe(true);
    });
    it('does not fall back when the log token carries no account', async () => {
      // 't' is not a JWT: the fallback cannot know which account to attribute the batch to.
      const { shipper, primaryCalls, fallbackCalls, failures, token } = newTwoDestShipper(
        [new Response(null, { status: 503 }), new Response(null, { status: 503 }), new Response(null, { status: 503 })],
        [],
        't',
      );
      await shipper.send(new Uint8Array([1]), 't');
      expect(primaryCalls).toHaveLength(3);
      expect(fallbackCalls).toHaveLength(0);
      expect(shipper.failedBatches()).toBe(1);
      expect(failures).toHaveLength(1);
    });
  });

  it('does not fall back without clientSecret', async () => {
    const { shipper, calls, failures } = newShipper([
      new Response(null, { status: 503 }),
      new Response(null, { status: 503 }),
      new Response(null, { status: 503 }),
    ]);
    await shipper.send(new Uint8Array([1]), 't');
    expect(calls).toHaveLength(3);
    expect(shipper.failedBatches()).toBe(1);
    expect(failures).toHaveLength(1);
  });

  it('does not retry other statuses', async () => {
    const { shipper, calls, failures } = newShipper([new Response(null, { status: 401 })]);
    await shipper.send(new Uint8Array([1]), 't');
    expect(calls).toHaveLength(1);
    expect(String((failures[0] as AggregateError).errors[0])).toMatch(/HTTP 401/);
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
