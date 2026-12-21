// Vue 3 binding: serves useFlag / useFlagDetails from a bundle resolved on the server (resolveConfidence
// from ./web) and logs exposure through the apply endpoint (handleApplyRequest). Works in Nuxt or any
// Vue SSR setup. The logic lives in ../client/core; this file only adds Vue's provide/inject and onMounted.

import type { FlagValue } from '@openfeature/core';
import {
  computed,
  getCurrentInstance,
  inject,
  onMounted,
  toValue,
  watch,
  type App,
  type ComputedRef,
  type InjectionKey,
  type MaybeRefOrGetter,
} from 'vue';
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

interface ConfidenceInjection {
  bundle: ComputedRef<FlagBundle | undefined>;
  apply: ApplyFn;
}

const CONFIDENCE: InjectionKey<ConfidenceInjection> = Symbol('confidence');

export interface ConfidenceOptions {
  /** Where `handleApplyRequest` is mounted. */
  apiPath?: string;
}

/**
 * Makes a server-resolved bundle available to `useFlag` / `useFlagDetails` in the whole app.
 * Pass a ref or getter, so a bundle from a newer resolve replaces the old one.
 *
 * @example Nuxt (plugins/confidence.ts)
 * export default defineNuxtPlugin(nuxtApp => {
 *   provideConfidence(nuxtApp.vueApp, useState<ConfidencePageProps>('confidence'));
 * });
 */
export function provideConfidence(
  app: App,
  bundle: MaybeRefOrGetter<FlagBundle | undefined>,
  { apiPath = DEFAULT_APPLY_PATH }: ConfidenceOptions = {},
): void {
  const current = computed(() => toValue(bundle));
  const applied = createAppliedTracker();
  const apply: ApplyFn = flagName => {
    const value = current.value;
    if (!value || !applied.first(value.resolveId, flagName)) return Promise.resolve();
    return createHttpApply(value.resolveToken, apiPath)(flagName);
  };
  app.provide(CONFIDENCE, { bundle: current, apply });
}

export interface UseFlagOptions {
  /** Set to false for manual exposure with `expose()`. Default: expose when the component mounts. */
  expose?: boolean;
}

export interface FlagDetails<T extends FlagValue> {
  details: ComputedRef<ResolutionDetails<T> & { flagKey: string }>;
  /** Logs exposure. Only for `{ expose: false }`; ignored with auto exposure. */
  expose: () => void;
}

const warnedFlags = new Set<string>();

/** The flag's value (dot notation reads a property). Exposure is logged when the component mounts. */
export function useFlag<T extends FlagValue>(flagKey: string, defaultValue: T): ComputedRef<T> {
  const { details } = useFlagDetails(flagKey, defaultValue);
  return computed(() => details.value.value);
}

export function useFlagDetails<T extends FlagValue>(
  flagKey: string,
  defaultValue: T,
  options?: UseFlagOptions,
): FlagDetails<T> {
  const ctx = inject(CONFIDENCE, null);
  if (!ctx && !warnedFlags.has(flagKey)) {
    warnedFlags.add(flagKey);
    devWarn(`[Confidence] useFlag("${flagKey}") called without provideConfidence. Returning default value.`);
  }

  const evaluation = computed(() =>
    evaluateFlag(
      ctx?.bundle.value ?? FlagBundles.error(ErrorCode.GENERAL, 'useFlag called without provideConfidence'),
      flagKey,
      defaultValue,
    ),
  );
  const doExpose = () => exposeFlag(evaluation.value, ctx?.apply);

  const autoExpose = options?.expose !== false;
  if (autoExpose && getCurrentInstance()) {
    // onMounted runs in the browser only, so server rendering never logs exposure.
    onMounted(() => {
      doExpose();
      // A bundle from a new resolve while mounted (e.g. after navigation) logs exposure again.
      watch(() => ctx?.bundle.value?.resolveId, doExpose);
    });
  }

  return {
    details: computed(() => {
      const { flagName: _flagName, ...resolution } = evaluation.value;
      return { flagKey, ...resolution };
    }),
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
