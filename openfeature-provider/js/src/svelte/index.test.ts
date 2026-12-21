/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { flushSync, mount, unmount, type Component } from 'svelte';
import type FlagBundle from '../flag-bundle';
import App from './fixtures/App.svelte';
import Flag from './fixtures/Flag.svelte';
import ScriptOnly from './fixtures/ScriptOnly.svelte';
import Manual from './fixtures/Manual.svelte';
import { holder } from './fixtures/holder.svelte';
import { manual } from './fixtures/manual';

const bundle = (resolveId: string): FlagBundle => ({
  resolveId,
  resolveToken: `sealed-${resolveId}`,
  flags: { 'my-flag': { value: { enabled: true }, reason: 'MATCH', variant: 'on', shouldApply: true } },
});

let fetchMock: ReturnType<typeof vi.fn>;
let app: ReturnType<typeof mount> | undefined;
const target = () => document.body;
const render = (child: Component, props: { count?: number; apiPath?: string } = {}) => {
  app = mount(App, { target: target(), props: { child, ...props } });
  flushSync();
};
const flush = () => new Promise(r => setTimeout(r, 0));

beforeEach(() => {
  holder.bundle = bundle('r1');
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  if (app) unmount(app);
  app = undefined;
  vi.unstubAllGlobals();
});

describe('Svelte binding', () => {
  it('logs exposure once on mount, with the sealed token, to the apply path', async () => {
    render(Flag, { count: 2, apiPath: '/custom' });
    expect(target().textContent).toContain('Welcome');
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/custom');
    expect(JSON.parse(init.body)).toEqual({ resolveToken: 'sealed-r1', flagName: 'my-flag' });
  });

  it('logs exposure again for a bundle from a new resolve, and re-renders', async () => {
    render(Flag);
    holder.bundle = { ...bundle('r2'), flags: {} };
    flushSync();
    await flush();

    expect(target().textContent).toContain('Not welcome');
    holder.bundle = bundle('r3');
    flushSync();
    await flush();
    expect(fetchMock.mock.calls.map(c => JSON.parse(c[1].body).resolveToken)).toEqual(['sealed-r1', 'sealed-r3']);
  });

  it('logs exposure for a new resolve even when the value is only read once in script', async () => {
    render(ScriptOnly);
    holder.bundle = bundle('r2');
    flushSync();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns the default and logs nothing without a bundle', async () => {
    holder.bundle = undefined;
    render(Flag);
    await flush();
    expect(target().textContent).toContain('Not welcome');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('logs exposure only when expose() is called, with { expose: false }', async () => {
    render(Manual);
    await flush();
    expect(manual.flag!.details).toMatchObject({ flagKey: 'my-flag.enabled', value: true, variant: 'on' });
    expect(fetchMock).not.toHaveBeenCalled();

    manual.flag!.expose();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
