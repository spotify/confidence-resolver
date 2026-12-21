import { describe, it, expect, vi, afterEach } from 'vitest';
import { createAppliedTracker, createHttpApply, evaluateFlag } from './core';
import type FlagBundle from '../flag-bundle';

describe('createAppliedTracker', () => {
  it('lets each flag through once per resolve, and again for a new resolve', () => {
    const tracker = createAppliedTracker();
    expect(tracker.first('r1', 'a')).toBe(true);
    expect(tracker.first('r1', 'a')).toBe(false);
    expect(tracker.first('r1', 'b')).toBe(true);
    expect(tracker.first('r2', 'a')).toBe(true);
  });
});

describe('createHttpApply', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('POSTs the token and flag name to the apply path', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);

    await createHttpApply('sealed', '/x')('my-flag');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/x');
    expect(JSON.parse(init.body)).toEqual({ resolveToken: 'sealed', flagName: 'my-flag' });
  });

  it('sends nothing without a token, and never rejects', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await createHttpApply(undefined)('my-flag');
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(createHttpApply('t')('my-flag')).resolves.toBeUndefined();
    warn.mockRestore();
  });
});

describe('evaluateFlag', () => {
  it('reads a property with dot notation and names the base flag', () => {
    const bundle: FlagBundle = {
      resolveId: 'r',
      resolveToken: 't',
      flags: { 'my-flag': { value: { enabled: true }, reason: 'MATCH', variant: 'on', shouldApply: true } },
    } as FlagBundle;
    const result = evaluateFlag(bundle, 'my-flag.enabled', false);
    expect(result.flagName).toBe('my-flag');
    expect(result.value).toBe(true);
  });
});
