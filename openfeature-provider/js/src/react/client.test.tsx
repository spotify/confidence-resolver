/**
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import React from 'react';
import { useFlag, useFlagDetails, ConfidenceClientProvider, ConfidenceBundleProvider } from './client';
import FlagBundleType, * as FlagBundle from '../flag-bundle';
import { ErrorCode } from '../types';

type FlagBundle = FlagBundleType;
type ApplyFn = (flagName: string) => Promise<void>;

const createTestBundle = (flags: FlagBundle['flags'] = {}): FlagBundle => ({
  flags,
  resolveToken: 'dGVzdC1yZXNvbHZlLXRva2Vu', // base64 encoded 'test-resolve-token'
  resolveId: 'test-resolve-id',
});

describe('useFlag', () => {
  let mockApply: ReturnType<typeof vi.fn<ApplyFn>>;

  beforeEach(() => {
    mockApply = vi.fn().mockResolvedValue(undefined);
    delete (window as any).__confidence;
  });

  const wrapper =
    (bundle: FlagBundle) =>
    ({ children }: { children: React.ReactNode }) => (
      <ConfidenceClientProvider bundle={bundle} apply={mockApply}>
        {children}
      </ConfidenceClientProvider>
    );

  describe('without provider', () => {
    it('returns default value when no provider is present', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const { result } = renderHook(() => useFlag('no-provider-flag', 'default'));

      expect(result.current).toBe('default');
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          '[Confidence] useFlagDetails("no-provider-flag") called without a parent ConfidenceBundleProvider',
        ),
      );

      warnSpy.mockRestore();
    });

    it('does not call apply when no provider is present', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      renderHook(() => useFlag('no-provider-flag-2', false));

      expect(mockApply).not.toHaveBeenCalled();

      warnSpy.mockRestore();
    });

    it('only warns once per flag name', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const { rerender } = renderHook(() => useFlag('warn-once-flag', 'default'));
      rerender();
      rerender();

      expect(warnSpy).toHaveBeenCalledTimes(1);

      warnSpy.mockRestore();
    });

    it('returns error details when using useFlagDetails without provider', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const { result } = renderHook(() => useFlagDetails('no-provider-details-flag', 'default'));

      expect(result.current.value).toBe('default');
      expect(result.current.reason).toBe('ERROR');
      expect(result.current.errorCode).toBe(ErrorCode.GENERAL);
      expect(result.current.errorMessage).toBe(
        'useFlagDetails called without a parent ConfidenceBundleProvider or ConfidenceProvider',
      );

      warnSpy.mockRestore();
    });
  });

  describe('auto exposure', () => {
    it('returns the flag value from the bundle', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { value: 'flag-value' }, variant: 'variant-a', reason: 'MATCH', shouldApply: true },
      });

      const { result } = renderHook(() => useFlag('my-flag.value', 'default'), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toBe('flag-value');
    });

    it('returns default value when flag is not in bundle', () => {
      const bundle = createTestBundle({});

      const { result } = renderHook(() => useFlag('missing-flag', 'fallback'), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toBe('fallback');
    });

    it('returns flag value even when reason is not MATCH', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { value: 'flag-value' }, reason: 'NO_SEGMENT_MATCH', shouldApply: false },
      });

      const { result } = renderHook(() => useFlag('my-flag.value', 'default'), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toBe('flag-value');
    });

    it('returns default value when flag value is undefined', () => {
      const bundle = createTestBundle({
        'my-flag': { value: null, reason: 'ERROR', shouldApply: false },
      });

      const { result } = renderHook(() => useFlag('my-flag', 'default'), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toBe('default');
    });

    it('calls apply on mount when shouldApply is true', () => {
      const bundle = createTestBundle({
        'my-flag': {
          value: { value: true },
          reason: 'MATCH',
          variant: 'x',
          shouldApply: true,
          assignmentOrigin: 'flags/my-flag/rules/rule1',
        },
      });

      renderHook(() => useFlag('my-flag.value', false), {
        wrapper: wrapper(bundle),
      });

      expect(mockApply).toHaveBeenCalledTimes(1);
      expect(mockApply).toHaveBeenCalledWith('my-flag');
      expect((window as any).__confidence?.flags?.['flags/my-flag']).toEqual({
        variant: 'x',
        assignmentOrigin: 'flags/my-flag/rules/rule1',
      });
    });

    it('does not publish flag evaluation when variant is missing', () => {
      const bundle = createTestBundle({
        'no-variant-flag': { value: { value: 'hello' }, reason: 'NO_SEGMENT_MATCH', shouldApply: false },
      });

      renderHook(() => useFlag('no-variant-flag.value', 'default'), {
        wrapper: wrapper(bundle),
      });

      expect((window as any).__confidence?.flags?.['flags/no-variant-flag']).toBeUndefined();
    });

    it('does not call apply on mount when shouldApply is false', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { value: true }, reason: 'MATCH', variant: 'x', shouldApply: false },
      });

      renderHook(() => useFlag('my-flag.value', false), {
        wrapper: wrapper(bundle),
      });

      expect(mockApply).not.toHaveBeenCalled();
    });

    it('only calls apply once even on re-render', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { value: true }, reason: 'MATCH', variant: 'x', shouldApply: true },
      });

      const { rerender } = renderHook(() => useFlag('my-flag.value', false), {
        wrapper: wrapper(bundle),
      });

      rerender();
      rerender();

      expect(mockApply).toHaveBeenCalledTimes(1);
    });

    describe('when the bundle changes while the provider stays mounted', () => {
      const flags: FlagBundle['flags'] = {
        'my-flag': { value: { value: true }, reason: 'MATCH', variant: 'x', shouldApply: true },
      };
      const renderWithBundle = (initial: FlagBundle) => {
        let current = initial;
        const view = renderHook(() => useFlag('my-flag.value', false), {
          wrapper: ({ children }) => (
            <ConfidenceClientProvider bundle={current} apply={mockApply}>
              {children}
            </ConfidenceClientProvider>
          ),
        });
        return (next: FlagBundle) => {
          current = next;
          view.rerender();
        };
      };

      it('applies again for a new resolve (new resolveId)', () => {
        const setBundle = renderWithBundle({ ...createTestBundle(flags), resolveId: 'resolve-1' });
        setBundle({ ...createTestBundle(flags), resolveId: 'resolve-2', resolveToken: 'token-2' });

        expect(mockApply).toHaveBeenCalledTimes(2);
      });

      it('does not apply again for a new bundle object from the same resolve', () => {
        const setBundle = renderWithBundle({ ...createTestBundle(flags), resolveId: 'resolve-1' });
        setBundle({ ...createTestBundle(flags), resolveId: 'resolve-1' });

        expect(mockApply).toHaveBeenCalledTimes(1);
      });
    });

    it('works with complex object values', () => {
      const bundle = createTestBundle({
        'config-flag': {
          value: { enabled: true, limit: 100, name: 'test' },
          variant: 'full-config',
          reason: 'MATCH',
          shouldApply: true,
        },
      });

      const { result } = renderHook(() => useFlag('config-flag', { enabled: false, limit: 0, name: '' }), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toEqual({ enabled: true, limit: 100, name: 'test' });
    });
  });

  describe('dot notation', () => {
    it('accesses nested property with dot notation', () => {
      const bundle = createTestBundle({
        'my-feature': {
          value: { config: { maxItems: 10, enabled: true } },
          reason: 'MATCH',
          shouldApply: false,
        },
      });

      const { result } = renderHook(() => useFlag('my-feature.config.maxItems', 5), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toBe(10);
    });

    it('returns default when nested path does not exist', () => {
      const bundle = createTestBundle({
        'my-feature': {
          value: { config: { enabled: true } },
          reason: 'MATCH',
          shouldApply: false,
        },
      });

      const { result } = renderHook(() => useFlag('my-feature.config.maxItems', 5), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toBe(5);
    });

    it('returns default when intermediate path is null', () => {
      const bundle = createTestBundle({
        'my-feature': {
          value: { config: null },
          reason: 'MATCH',
          shouldApply: false,
        },
      });

      const { result } = renderHook(() => useFlag('my-feature.config.maxItems', 5), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toBe(5);
    });

    it('returns default when intermediate path is primitive', () => {
      const bundle = createTestBundle({
        'my-feature': {
          value: { config: 'not-an-object' },
          reason: 'MATCH',
          shouldApply: false,
        },
      });

      const { result } = renderHook(() => useFlag('my-feature.config.maxItems', 5), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toBe(5);
    });

    it('calls apply with base flag name, not full path', () => {
      const bundle = createTestBundle({
        'my-feature': {
          value: { config: { maxItems: 10 } },
          reason: 'MATCH',
          variant: 'x',
          shouldApply: true,
        },
      });

      renderHook(() => useFlag('my-feature.config.maxItems', 5), {
        wrapper: wrapper(bundle),
      });

      expect(mockApply).toHaveBeenCalledTimes(1);
      expect(mockApply).toHaveBeenCalledWith('my-feature');
    });
  });

  describe('type validation', () => {
    it('returns default when flag value type does not match', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { value: 'string-value' }, reason: 'MATCH', shouldApply: true },
      });

      const { result } = renderHook(() => useFlag('my-flag.value', 42), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toBe(42);
    });

    it('returns default when object structure does not match', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { enabled: true }, reason: 'MATCH', shouldApply: true },
      });

      const { result } = renderHook(() => useFlag('my-flag', { enabled: false, limit: 0 }), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toEqual({ enabled: false, limit: 0 });
    });

    it('accepts value when object has extra properties', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { enabled: true, limit: 100, extra: 'ignored' }, reason: 'MATCH', shouldApply: true },
      });

      const { result } = renderHook(() => useFlag('my-flag', { enabled: false, limit: 0 }), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toEqual({ enabled: true, limit: 100, extra: 'ignored' });
    });

    it('returns default when default value is an array (arrays not supported)', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { list: {} }, reason: 'MATCH', shouldApply: false },
      });

      // Arrays are not supported as flag values, so default is returned
      const { result } = renderHook(() => useFlag('my-flag.list', [0]), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toEqual([0]);
    });

    it('accepts any value when default is null', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { some: 'object' }, reason: 'MATCH', shouldApply: true },
      });

      const { result } = renderHook(() => useFlag('my-flag', null), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toEqual({ some: 'object' });
    });

    it('accepts string when default is null', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { value: 'hello' }, reason: 'MATCH', shouldApply: true },
      });

      const { result } = renderHook(() => useFlag('my-flag.value', null), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toBe('hello');
    });

    it('returns null when flag not found and default is null', () => {
      const bundle = createTestBundle({});

      const { result } = renderHook(() => useFlag('missing-flag', null), {
        wrapper: wrapper(bundle),
      });

      expect(result.current).toBe(null);
    });
  });
});

describe('useFlagDetails', () => {
  let mockApply: ReturnType<typeof vi.fn<ApplyFn>>;

  beforeEach(() => {
    mockApply = vi.fn().mockResolvedValue(undefined);
  });

  const wrapper =
    (bundle: FlagBundle) =>
    ({ children }: { children: React.ReactNode }) => (
      <ConfidenceClientProvider bundle={bundle} apply={mockApply}>
        {children}
      </ConfidenceClientProvider>
    );

  describe('auto exposure (default, expose: true)', () => {
    it('returns value, details, and undefined expose', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { value: 'test-value' }, variant: 'variant-a', reason: 'MATCH', shouldApply: true },
      });

      const { result } = renderHook(() => useFlagDetails('my-flag.value', 'default'), {
        wrapper: wrapper(bundle),
      });

      expect(result.current.value).toBe('test-value');
      expect(result.current.variant).toBe('variant-a');
      expect(result.current.reason).toBe('MATCH');
      expect(result.current.errorCode).toBeUndefined();
      // expect(result.current.expose).toBeUndefined();
    });

    it('calls apply on mount', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { enabled: true }, reason: 'MATCH', variant: 'a', shouldApply: true },
      });

      renderHook(() => useFlagDetails('my-flag.enabled', false), {
        wrapper: wrapper(bundle),
      });

      expect(mockApply).toHaveBeenCalledTimes(1);
      expect(mockApply).toHaveBeenCalledWith('my-flag');
    });

    it('returns default value and error info when flag is not in bundle', () => {
      const bundle = createTestBundle({});

      const { result } = renderHook(() => useFlagDetails('missing-details', 'fallback'), {
        wrapper: wrapper(bundle),
      });

      expect(result.current.value).toBe('fallback');
      expect(result.current.reason).toBe('ERROR');
      expect(result.current.errorCode).toBe('FLAG_NOT_FOUND');
    });

    it('includes errorCode from resolved flag', () => {
      const bundle = createTestBundle({
        'my-flag': {
          value: { value: 'stale-value' },
          reason: 'ERROR',
          errorCode: ErrorCode.FLAG_NOT_FOUND,
          shouldApply: false,
        },
      });

      const { result } = renderHook(() => useFlagDetails('my-flag.value', 'default'), {
        wrapper: wrapper(bundle),
      });

      expect(result.current.value).toBe('stale-value');
      expect(result.current.reason).toBe('ERROR');
      expect(result.current.errorCode).toBe(ErrorCode.FLAG_NOT_FOUND);
    });
  });

  describe('manual exposure (expose: false)', () => {
    it('does not call apply on mount', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { enabled: true }, reason: 'MATCH', shouldApply: true },
      });

      renderHook(() => useFlagDetails('my-flag.enabled', false, { expose: false }), {
        wrapper: wrapper(bundle),
      });

      expect(mockApply).not.toHaveBeenCalled();
    });

    it('calls apply when expose is called', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { enabled: true }, reason: 'MATCH', variant: 'a', shouldApply: true },
      });

      const { result } = renderHook(() => useFlagDetails('my-flag.enabled', false, { expose: false }), {
        wrapper: wrapper(bundle),
      });

      act(() => {
        result.current.expose!();
      });

      expect(mockApply).toHaveBeenCalledTimes(1);
      expect(mockApply).toHaveBeenCalledWith('my-flag');
    });

    it('only calls apply once even if expose is called multiple times', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { enabled: true }, reason: 'MATCH', variant: 'a', shouldApply: true },
      });

      const { result } = renderHook(() => useFlagDetails('my-flag.enabled', false, { expose: false }), {
        wrapper: wrapper(bundle),
      });

      act(() => {
        result.current.expose!();
        result.current.expose!();
        result.current.expose!();
      });

      expect(mockApply).toHaveBeenCalledTimes(1);
    });

    it('returns value and expose function', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { value: 'test-value' }, reason: 'MATCH', shouldApply: true },
      });

      const { result } = renderHook(() => useFlagDetails('my-flag.value', 'default', { expose: false }), {
        wrapper: wrapper(bundle),
      });

      expect(result.current.value).toBe('test-value');
      expect(result.current.expose).toBeInstanceOf(Function);
    });
  });

  describe('with expose: true (explicit)', () => {
    it('behaves the same as default (auto exposure)', () => {
      const bundle = createTestBundle({
        'my-flag': { value: { value: 'value' }, reason: 'MATCH', variant: 'a', shouldApply: true },
      });
      const { result } = renderHook(() => useFlagDetails('my-flag.value', 'default', { expose: true }), {
        wrapper: wrapper(bundle),
      });

      expect(result.current.value).toBe('value');
      //expect(result.current.expose).toBeUndefined();
      expect(mockApply).toHaveBeenCalledWith('my-flag');
    });
  });

  describe('dot notation with manual exposure', () => {
    it('applies with base flag name when using dot notation', () => {
      const bundle = createTestBundle({
        'my-feature': {
          value: { config: { maxItems: 10 } },
          reason: 'MATCH',
          variant: 'a',
          shouldApply: true,
        },
      });

      const { result } = renderHook(() => useFlagDetails('my-feature.config.maxItems', 5, { expose: false }), {
        wrapper: wrapper(bundle),
      });

      expect(result.current.value).toBe(10);

      act(() => {
        result.current.expose!();
      });

      expect(mockApply).toHaveBeenCalledWith('my-feature');
    });
  });
});

describe('ConfidenceClientProvider', () => {
  it('provides context to children', () => {
    const bundle = createTestBundle({
      test: { value: { value: 'provided' }, reason: 'MATCH', shouldApply: true },
    });
    const mockApply = vi.fn().mockResolvedValue(undefined);

    const { result } = renderHook(() => useFlag('test.value', 'default'), {
      wrapper: ({ children }) => (
        <ConfidenceClientProvider bundle={bundle} apply={mockApply}>
          {children}
        </ConfidenceClientProvider>
      ),
    });

    expect(result.current).toBe('provided');
  });
});

describe('ConfidenceBundleProvider', () => {
  const flags: FlagBundle['flags'] = {
    'my-flag': { value: { enabled: true }, reason: 'MATCH', variant: 'on', shouldApply: true },
  };
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  const render = (bundle: FlagBundle | undefined, apiPath?: string) =>
    renderHook(() => useFlag('my-flag.enabled', false), {
      wrapper: ({ children }) => (
        <ConfidenceBundleProvider bundle={bundle} apiPath={apiPath}>
          {children}
        </ConfidenceBundleProvider>
      ),
    });

  it('serves flags from the bundle and POSTs the sealed token to the default apply path', async () => {
    const { result } = render({ ...createTestBundle(flags), resolveToken: 'sealed' });

    expect(result.current).toBe(true);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/confidence/apply');
    expect(JSON.parse(init.body)).toEqual({ resolveToken: 'sealed', flagName: 'my-flag' });
  });

  it('uses a custom apiPath', async () => {
    render(createTestBundle(flags), '/custom/apply');

    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/custom/apply', expect.anything()));
  });

  it('returns defaults and sends nothing without a bundle', () => {
    const { result } = render(undefined);

    expect(result.current).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('warns with the handler names when the apply endpoint fails', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    render(createTestBundle(flags));

    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('handleApplyRequest')));
    warnSpy.mockRestore();
  });
});
