'use client';

import { createContext, useContext, useEffect, useCallback, useRef } from 'react';
import type { EvaluationDetails, FlagValue } from '@openfeature/core';
import type FlagBundleType from '../flag-bundle';
import * as FlagBundle from '../flag-bundle';
import { devWarn } from '../util';
import { ErrorCode } from '../types';
import { publishFlagEvaluation } from '../flag-evaluation-global';

type FlagBundle = FlagBundleType;

type ApplyFn = (flagName: string) => Promise<void>;

interface ConfidenceContextValue {
  bundle: FlagBundle;
  apply: ApplyFn;
}

const ConfidenceContext = createContext<ConfidenceContextValue | null>(null);

const warnedFlags = new Set<string>();

/** @internal */
export interface ConfidenceClientProviderProps {
  bundle: FlagBundle;
  apply: ApplyFn;
  children: React.ReactNode;
}

/** @internal */
export function ConfidenceClientProvider({
  bundle,
  apply,
  children,
}: ConfidenceClientProviderProps): React.ReactElement {
  // One set per resolve: a new resolveId (e.g. after the context changed) must log exposure again,
  // even though the provider stays mounted across client-side navigation. A ref, not useMemo:
  // React may drop memoized values, which would re-send exposures.
  const applied = useRef({ resolveId: bundle.resolveId, flags: new Set<string>() });
  if (applied.current.resolveId !== bundle.resolveId) {
    applied.current = { resolveId: bundle.resolveId, flags: new Set<string>() };
  }

  const filteredApply = useCallback<ApplyFn>(
    (flagName: string) => {
      const { flags } = applied.current;
      if (flags.has(flagName)) {
        return Promise.resolve();
      }
      flags.add(flagName);
      return apply(flagName);
    },
    [apply],
  );

  return <ConfidenceContext.Provider value={{ bundle, apply: filteredApply }}>{children}</ConfidenceContext.Provider>;
}

interface UseFlagOptions {
  /** Set to false for manual exposure control. Default is true (auto-expose on mount). */
  expose?: boolean;
}

/**
 * Details returned by useFlagDetails hook.
 * Always includes an expose function for manual exposure logging.
 */
export interface ClientEvaluationDetails<T extends FlagValue> extends EvaluationDetails<T> {
  /** Function to manually log exposure. No-op if already auto-exposed or if called multiple times. */
  expose: () => void;
}

const DEFAULT_APPLY_PATH = '/api/confidence/apply';

export interface ConfidenceBundleProviderProps {
  /**
   * The bundle resolved on the server with `resolveConfidence` (or `withConfidence` in the Next
   * Pages Router), passed down from your loader or page props. Without one, hooks return defaults.
   */
  bundle?: FlagBundle;
  /** Where `handleApplyRequest` (or Next's `applyHandler`) is mounted. */
  apiPath?: string;
  children: React.ReactNode;
}

/**
 * Serves `useFlag` / `useFlagDetails` from a bundle resolved on the server, and logs exposure by
 * POSTing the bundle's sealed token to your apply endpoint. Works with any framework that renders
 * React on the server: React Router, TanStack Start, the Next.js Pages Router, ...
 */
export function ConfidenceBundleProvider({
  bundle,
  apiPath = DEFAULT_APPLY_PATH,
  children,
}: ConfidenceBundleProviderProps): React.ReactElement {
  const resolveToken = bundle?.resolveToken;

  const apply = useCallback(
    async (flagName: string) => {
      if (!resolveToken) return;
      try {
        const res = await fetch(apiPath, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ resolveToken, flagName }),
          keepalive: true,
        });
        // Not devWarn: bundlers replace process.env.NODE_ENV, but `process` itself is undefined in Vite browsers.
        if (!res.ok && process.env.NODE_ENV !== 'production') {
          // eslint-disable-next-line no-console
          console.warn(
            `[Confidence] apply failed: ${res.status} ${res.statusText}. ` +
              `Mount handleApplyRequest (or applyHandler in Next.js) at ${apiPath} and ensure a ConfidenceServerProviderLocal is registered.`,
          );
        }
      } catch (err) {
        if (process.env.NODE_ENV !== 'production') {
          // eslint-disable-next-line no-console
          console.warn('[Confidence] apply request failed:', err);
        }
      }
    },
    [resolveToken, apiPath],
  );

  if (!bundle) return <>{children}</>;
  return (
    <ConfidenceClientProvider bundle={bundle} apply={apply}>
      {children}
    </ConfidenceClientProvider>
  );
}

/**
 * React hook for accessing Confidence feature flag values.
 *
 * Automatically logs exposure when the component mounts.
 * Supports dot notation to access nested properties within a flag value.
 *
 * @param flagKey - The flag key, optionally with dot notation for nested access (e.g., 'my-flag.config.enabled')
 * @param defaultValue - Default value if flag or nested property is not found
 * @returns The flag value (or nested property value)
 *
 * @example Basic usage
 * ```tsx
 * const enabled = useFlag('my-feature', false);
 * ```
 *
 * @example Dot notation for nested properties
 * ```tsx
 * // Flag value: { config: { maxItems: 10, enabled: true } }
 * const maxItems = useFlag('my-feature.config.maxItems', 5);
 * const enabled = useFlag('my-feature.config.enabled', false);
 * ```
 *
 * @see useFlagDetails for manual exposure control
 */
export function useFlag<T extends FlagValue>(flagKey: string, defaultValue: T): T {
  return useFlagDetails(flagKey, defaultValue).value;
}

/**
 * React hook for accessing Confidence feature flag values with full details.
 *
 * Returns the flag value along with variant, reason, and error information.
 * By default, automatically logs exposure when the component mounts.
 * Use `{ expose: false }` for manual exposure control.
 *
 * Supports dot notation to access nested properties within a flag value.
 *
 * @param flagKey - The flag key, optionally with dot notation for nested access (e.g., 'my-flag.config.enabled')
 * @param defaultValue - Default value if flag or nested property is not found
 * @param options - Use `{ expose: false }` for manual exposure control
 * @returns EvaluationDetails with value, flagKey, flagMetadata, variant, reason, errorCode, errorMessage, and expose function.
 *
 * @example Auto exposure with full details
 * ```tsx
 * const { value, variant, reason } = useFlagDetails('my-feature', false);
 * console.log(`Got ${value} from variant ${variant}, reason: ${reason}`);
 * ```
 *
 * @example Manual exposure
 * ```tsx
 * const { value: enabled, expose } = useFlagDetails('my-feature', false, { expose: false });
 *
 * const handleClick = () => {
 *   if (enabled) {
 *     expose(); // Log exposure only when user interacts
 *     doSomething();
 *   }
 * };
 * ```
 *
 * @example Error handling
 * ```tsx
 * const { value, errorCode } = useFlagDetails('my-feature', false);
 * if (errorCode === 'FLAG_NOT_FOUND') {
 *   console.warn('Flag not configured');
 * }
 * ```
 */
export function useFlagDetails<T extends FlagValue>(
  flagKey: string,
  defaultValue: T,
  options?: UseFlagOptions,
): ClientEvaluationDetails<T> {
  const ctx = useContext(ConfidenceContext);

  // Warn if no provider is present (only once per flag)
  if (!ctx && !warnedFlags.has(flagKey)) {
    warnedFlags.add(flagKey);
    devWarn(
      `[Confidence] useFlagDetails("${flagKey}") called without a parent ConfidenceBundleProvider (or ConfidenceProvider in the App Router). Returning default value.`,
    );
  }

  const bundle =
    ctx?.bundle ??
    FlagBundle.error(
      ErrorCode.GENERAL,
      'useFlagDetails called without a parent ConfidenceBundleProvider or ConfidenceProvider',
    );
  // Parse dot notation: first part is flag name, rest is path within value
  const [baseFlagName] = flagKey.split('.', 1);

  const resolution = FlagBundle.resolve(bundle, flagKey, defaultValue);

  const autoExpose = options?.expose !== false;

  // Internal function to actually log exposure
  const doExpose = useCallback(() => {
    if (resolution.shouldApply) {
      ctx?.apply(baseFlagName);
    }
    if (resolution.variant) {
      publishFlagEvaluation(`flags/${baseFlagName}`, resolution.variant, resolution.assignmentOrigin ?? '');
    }
  }, [ctx, baseFlagName, resolution.shouldApply, resolution.variant, resolution.assignmentOrigin]);

  // Auto exposure effect
  useEffect(() => {
    if (autoExpose) {
      doExpose();
    }
  }, [autoExpose, doExpose]);

  // Expose function returned to caller
  const expose = useCallback(() => {
    if (autoExpose) {
      devWarn(`[Confidence] expose() called on "${flagKey}" but auto-exposure is enabled. Call is ignored.`);
    } else {
      doExpose();
    }
  }, [autoExpose, doExpose, flagKey]);

  return {
    flagKey,
    flagMetadata: {},
    ...resolution,
    expose,
  };
}
