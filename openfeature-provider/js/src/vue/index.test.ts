/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createApp, createSSRApp, defineComponent, h, nextTick, ref } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { provideConfidence, useFlag, useFlagDetails } from './index';
import type FlagBundle from '../flag-bundle';

const bundle = (resolveId: string): FlagBundle => ({
  resolveId,
  resolveToken: `sealed-${resolveId}`,
  flags: { 'my-flag': { value: { enabled: true }, reason: 'MATCH', variant: 'on', shouldApply: true } },
});

const Flag = defineComponent(() => {
  const enabled = useFlag('my-flag.enabled', false);
  return () => h('p', enabled.value ? 'Welcome' : 'Not welcome');
});

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

const flush = async () => {
  await nextTick();
  await new Promise(r => setTimeout(r, 0));
};

describe('Vue binding', () => {
  it('renders the flag on the server without logging exposure', async () => {
    const app = createSSRApp(Flag);
    provideConfidence(app, bundle('r1'));
    expect(await renderToString(app)).toContain('Welcome');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('logs exposure once on mount, with the sealed token, to the apply path', async () => {
    const app = createApp(() => [h(Flag), h(Flag)]);
    provideConfidence(app, bundle('r1'), { apiPath: '/custom' });
    app.mount(document.createElement('div'));
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/custom');
    expect(JSON.parse(init.body)).toEqual({ resolveToken: 'sealed-r1', flagName: 'my-flag' });
  });

  it('logs exposure again for a bundle from a new resolve', async () => {
    const current = ref(bundle('r1'));
    const app = createApp(Flag);
    provideConfidence(app, current);
    app.mount(document.createElement('div'));
    await flush();
    current.value = bundle('r2');
    await flush();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body).resolveToken).toBe('sealed-r2');
  });

  it('returns the default and logs nothing without provideConfidence', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const el = document.createElement('div');
    createApp(Flag).mount(el);
    await flush();
    expect(el.textContent).toBe('Not welcome');
    expect(fetchMock).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('logs exposure only when expose() is called, with { expose: false }', async () => {
    let expose = () => {};
    const Manual = defineComponent(() => {
      ({ expose } = useFlagDetails('my-flag.enabled', false, { expose: false }));
      return () => h('p');
    });
    const app = createApp(Manual);
    provideConfidence(app, bundle('r1'));
    app.mount(document.createElement('div'));
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();

    expose();
    await flush();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
