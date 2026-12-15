import { OpenFeature } from '@openfeature/server-sdk';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { confidenceClientBackend, handleApplyRequest, resolveConfidence } from './web';
import { __resetKeyCacheForTests, sealResolveToken } from './pages-router/token';

const post = (body: string) => new Request('http://x/apply', { method: 'POST', body });

describe('handleApplyRequest', () => {
  beforeAll(() => {
    process.env.CONFIDENCE_TOKEN_KEY = 'test-key-do-not-use-in-prod';
    __resetKeyCacheForTests();
  });

  afterEach(() => {
    OpenFeature.clearProviders();
  });

  it('returns 405 for non-POST', async () => {
    const res = await handleApplyRequest(new Request('http://x/apply'));
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('POST');
  });

  it('returns 400 for invalid JSON', async () => {
    expect((await handleApplyRequest(post('not json'))).status).toBe(400);
  });

  it('returns 400 when the token cannot be opened', async () => {
    OpenFeature.setProvider({ metadata: { name: 'ConfidenceServerProviderLocal' }, applyFlag: vi.fn() } as never);
    const res = await handleApplyRequest(post(JSON.stringify({ resolveToken: 'bogus', flagName: 'x' })));
    expect(res.status).toBe(400);
  });

  it('calls applyFlag on success and returns 204', async () => {
    const applyFlag = vi.fn();
    OpenFeature.setProvider({ metadata: { name: 'ConfidenceServerProviderLocal' }, applyFlag } as never);
    const body = JSON.stringify({ resolveToken: await sealResolveToken('the-real-token'), flagName: 'my-flag' });
    const res = await handleApplyRequest(post(body));
    expect(applyFlag).toHaveBeenCalledWith('the-real-token', 'my-flag');
    expect(res.status).toBe(204);
  });

  it('returns 400 when a field is missing or not a string', async () => {
    expect((await handleApplyRequest(post(JSON.stringify({ flagName: 'x' })))).status).toBe(400);
    expect((await handleApplyRequest(post(JSON.stringify({ resolveToken: 'a', flagName: 1 })))).status).toBe(400);
  });

  it('returns 503 when no Confidence provider is registered', async () => {
    const res = await handleApplyRequest(post(JSON.stringify({ resolveToken: 'a', flagName: 'x' })));
    expect(res.status).toBe(503);
  });

  it('returns 400 for an empty or overlong flag name', async () => {
    OpenFeature.setProvider({ metadata: { name: 'ConfidenceServerProviderLocal' }, applyFlag: vi.fn() } as never);
    const token = await sealResolveToken('t');
    expect((await handleApplyRequest(post(JSON.stringify({ resolveToken: token, flagName: '' })))).status).toBe(400);
    const long = JSON.stringify({ resolveToken: token, flagName: 'x'.repeat(257) });
    expect((await handleApplyRequest(post(long))).status).toBe(400);
  });

  it('returns 413 for a chunked body over the limit without a Content-Length, and stops reading', async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(4096));
        if (pulled > 100) controller.close();
      },
    });
    const req = new Request('http://x/apply', { method: 'POST', body, duplex: 'half' } as RequestInit);
    expect(req.headers.get('content-length')).toBeNull();
    expect((await handleApplyRequest(req)).status).toBe(413);
    expect(pulled).toBeLessThan(10);
  });

  it('counts bytes, not characters', async () => {
    // 3000 three-byte characters: 3000 chars but ~9 KB.
    const res = await handleApplyRequest(post(JSON.stringify({ resolveToken: '€'.repeat(3000), flagName: 'x' })));
    expect(res.status).toBe(413);
  });

  it('returns 413 for an oversized body', async () => {
    const res = await handleApplyRequest(post(JSON.stringify({ resolveToken: 'a'.repeat(9000), flagName: 'x' })));
    expect(res.status).toBe(413);
  });
});

describe('with a remote backend (Cloudflare Workers)', () => {
  beforeAll(() => {
    process.env.CONFIDENCE_TOKEN_KEY = 'test-key-do-not-use-in-prod';
    __resetKeyCacheForTests();
  });

  const remoteClient = () => ({
    resolve: vi.fn().mockResolvedValue({ flags: {}, resolveId: 'r1', resolveToken: 'raw-token' }),
    apply: vi.fn().mockResolvedValue({ ok: true }),
  });

  it('resolves through the client without applying, and seals the token', async () => {
    const client = remoteClient();
    const bundle = await resolveConfidence(
      { targetingKey: 'u1', country: 'SE' },
      { flags: ['f'], backend: confidenceClientBackend(client) },
    );

    const [flags, context, options] = client.resolve.mock.calls[0];
    expect(flags).toEqual(['f']);
    expect(context).toEqual({ targeting_key: 'u1', country: 'SE' });
    expect(options.apply).toBe(false);
    expect(bundle.resolveToken).not.toBe('raw-token');
  });

  it('applies through the client and hands the call to waitUntil, without a local provider', async () => {
    const client = remoteClient();
    const waitUntil = vi.fn();
    const backend = confidenceClientBackend(client, { waitUntil });
    const body = JSON.stringify({ resolveToken: await sealResolveToken('raw-token'), flagName: 'f' });

    const res = await handleApplyRequest(post(body), { backend });

    expect(res.status).toBe(204);
    expect(client.apply).toHaveBeenCalledWith('raw-token', 'f');
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });
});
