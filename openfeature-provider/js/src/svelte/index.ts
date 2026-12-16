// Svelte 5 binding: serves useFlag / useFlagDetails from a bundle resolved on the server (resolveConfidence
// from ./web) and logs exposure through the apply endpoint (handleApplyRequest). Works in SvelteKit or any
// Svelte SSR setup. The logic lives in ../client/core; this file only adds Svelte's context and onMount.
// Plain .ts (no runes) so it ships uncompiled: reactivity comes from the getter reading the caller's state.

import type { FlagValue } from '@openfeature/core';
import { getContext, hasContext, onMount, setContext } from 'svelte';
import type FlagBundle from '../flag-bundle';
import * as FlagBundles from '../flag-bundle';
import { ErrorCode, type ResolutionDetails } from '../types';
import { devWarn } from '../util';
import {
  type ApplyFn,
  DEFAULT_APPLY_PATH,
  createAppliedTracker,
  createHttpApply,
  evaluateFlag,
  exposeFlag,
} from '../client/core';

interface ConfidenceContext {
  bundle: () => FlagBundle | undefined;
  apply: ApplyFn;
}

// Context, never module state: a module is shared by every request on the server.
const CONFIDENCE = Symbol('confidence');

export interface ConfidenceOptions {
  /** Where `handleApplyRequest` is mounted. */
  apiPath?: string;
}

/**
 * Makes a server-resolved bundle available to `useFlag` / `useFlagDetails` below this component.
 * Pass a getter, so a bundle from a newer resolve replaces the old one.
 *
 * @example SvelteKit (src/routes/+layout.svelte)
 * let { data, children } = $props();
 * setConfidence(() => data.confidence);
 */
export function setConfidence(
  bundle: () => FlagBundle | undefined,
  { apiPath = DEFAULT_APPLY_PATH }: ConfidenceOptions = {},
): void {
  const applied = createAppliedTracker();
  const apply: ApplyFn = flagName => {
    const value = bundle();
    if (!value || !applied.first(value.resolveId, flagName)) return Promise.resolve();
    return createHttpApply(value.resolveToken, apiPath)(flagName);
  };
  setContext<ConfidenceContext>(CONFIDENCE, { bundle, apply });
}

export interface UseFlagOptions {
  /** Set to false for manual exposure with `expose()`. Default: expose when the component mounts. */
  expose?: boolean;
}

export interface FlagDetails<T extends FlagValue> {
  /** Reactive: read it in markup or `$derived`. */
  readonly details: ResolutionDetails<T> & { flagKey: string };
  /** Logs exposure. Only for `{ expose: false }`; ignored with auto exposure. */
  expose: () => void;
}

const warnedFlags = new Set<string>();

/** The flag's value (dot notation reads a property) as `.value`. Exposure is logged when the component mounts. */
export function useFlag<T extends FlagValue>(flagKey: string, defaultValue: T): { readonly value: T } {
  const flag = useFlagDetails(flagKey, defaultValue);
  return {
    get value() {
      return flag.details.value;
    },
  };
}

export function useFlagDetails<T extends FlagValue>(
  flagKey: string,
  defaultValue: T,
  options?: UseFlagOptions,
): FlagDetails<T> {
  const ctx = hasContext(CONFIDENCE) ? getContext<ConfidenceContext>(CONFIDENCE) : undefined;
  if (!ctx && !warnedFlags.has(flagKey)) {
    warnedFlags.add(flagKey);
    devWarn(`[Confidence] useFlag("${flagKey}") called without setConfidence. Returning default value.`);
  }

  const evaluate = () =>
    evaluateFlag(
      ctx?.bundle() ?? FlagBundles.error(ErrorCode.GENERAL, 'useFlag called without setConfidence'),
      flagKey,
      defaultValue,
    );
  const doExpose = () => exposeFlag(evaluate(), ctx?.apply);

  const autoExpose = options?.expose !== false;
  let mounted = false;
  let exposedResolveId: string | undefined;
  const exposeIfNewResolve = () => {
    const resolveId = ctx?.bundle()?.resolveId;
    if (resolveId === exposedResolveId) return;
    exposedResolveId = resolveId;
    doExpose();
  };
  if (autoExpose) {
    // onMount runs in the browser only, so server rendering never logs exposure.
    onMount(() => {
      mounted = true;
      exposeIfNewResolve();
    });
  }

  return {
    get details() {
      // A bundle from a new resolve while mounted (e.g. after invalidateAll) re-renders this read,
      // so exposure is logged again here without needing an $effect.
      if (autoExpose && mounted) exposeIfNewResolve();
      const { flagName: _flagName, ...resolution } = evaluate();
      return { flagKey, ...resolution };
    },
    expose: () => {
      if (autoExpose) {
        devWarn(`[Confidence] expose() called on "${flagKey}" but auto-exposure is enabled. Call is ignored.`);
      } else {
        doExpose();
      }
    },
  };
}

export type { FlagBundle };
