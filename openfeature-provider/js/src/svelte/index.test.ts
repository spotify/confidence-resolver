import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type FlagBundle from '../flag-bundle';

// Stand-in for a component tree: one shared context map and a queue of onMount callbacks
// (Svelte runs them only in the browser). The real wiring is checked in the SvelteKit playground.
const svelte = vi.hoisted(() => ({ context: new Map<unknown, unknown>(), mounts: [] as (() => void)[] }));
vi.mock('svelte', () => ({
  setContext: (k: unknown, v: unknown) => svelte.context.set(k, v),
  getContext: (k: unknown) => svelte.context.get(k),
  hasContext: (k: unknown) => svelte.context.has(k),
  onMount: (fn: () => void) => svelte.mounts.push(fn),
}));

import { setConfidence, useFlag, useFlagDetails } from './index';

const bundle = (resolveId: string): FlagBundle => ({
  resolveId,
  resolveToken: `sealed-${resolveId}`,
  flags: { 'my-flag': { value: { enabled: true }, reason: 'MATCH', variant: 'on', shouldApply: true } },
});

const mount = () => svelte.mounts.splice(0).forEach(fn => fn());
const flush = () => new Promise(r => setTimeout(r, 0));

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  svelte.context.clear();
  svelte.mounts.length = 0;
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('Svelte binding', () => {
  it('reads the flag without logging exposure before mount (server render)', async () => {
    setConfidence(() => bundle('r1'));
    expect(useFlag('my-flag.enabled', false).value).toBe(true);
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('logs exposure once on mount, with the sealed token, to the apply path', async () => {
    setConfidence(() => bundle('r1'), { apiPath: '/custom' });
    const a = useFlag('my-flag.enabled', false);
    useFlag('my-flag', {});
    mount();
    void a.value;
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/custom');
    expect(JSON.parse(init.body)).toEqual({ resolveToken: 'sealed-r1', flagName: 'my-flag' });
  });

  it('logs exposure again for a bundle from a new resolve', async () => {
    let current = bundle('r1');
    setConfidence(() => current);
    const flag = useFlag('my-flag.enabled', false);
    mount();
    current = bundle('r2');
    void flag.value; // the re-render after new load data
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).resolveToken).toBe('sealed-r2');
  });

  it('returns the default and logs nothing without setConfidence', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(useFlag('my-flag.enabled', false).value).toBe(false);
    mount();
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('logs exposure only when expose() is called, with { expose: false }', async () => {
    setConfidence(() => bundle('r1'));
    const { details, expose } = useFlagDetails('my-flag.enabled', false, { expose: false });
    mount();
    expect(details).toMatchObject({ flagKey: 'my-flag.enabled', value: true, variant: 'on' });
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();

    expose();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
