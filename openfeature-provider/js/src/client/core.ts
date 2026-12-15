// Framework-neutral client logic shared by the UI bindings (React today; Vue, Svelte, ... later).
// No framework imports here: a binding only adds its own context and "on mount" hook.

import type { FlagValue } from '@openfeature/core';
import type { ResolutionDetails } from '../types';
import type FlagBundleType from '../flag-bundle';
import * as FlagBundle from '../flag-bundle';
import { publishFlagEvaluation } from '../flag-evaluation-global';

type FlagBundle = FlagBundleType;

export type ApplyFn = (flagName: string) => Promise<void>;

export const DEFAULT_APPLY_PATH = '/api/confidence/apply';

/**
 * Remembers which flags were applied, per resolve: a bundle from a new resolve (new `resolveId`)
 * logs exposure again, the same resolve never twice.
 */
export function createAppliedTracker(): { first(resolveId: string, flagName: string): boolean } {
  let current = { resolveId: '', flags: new Set<string>() };
  return {
    first(resolveId, flagName) {
      if (current.resolveId !== resolveId) current = { resolveId, flags: new Set<string>() };
      if (current.flags.has(flagName)) return false;
      current.flags.add(flagName);
      return true;
    },
  };
}

/** An apply that POSTs the bundle's sealed resolve token to `handleApplyRequest` / `applyHandler`. */
export function createHttpApply(resolveToken: string | undefined, apiPath: string = DEFAULT_APPLY_PATH): ApplyFn {
  return async flagName => {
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
  };
}

export type FlagEvaluation<T extends FlagValue> = ResolutionDetails<T> & { flagName: string };

/** Evaluates `flagKey` (dot notation allowed) against a bundle; `flagName` is the part before the first dot. */
export function evaluateFlag<T extends FlagValue>(
  bundle: FlagBundle,
  flagKey: string,
  defaultValue: T,
): FlagEvaluation<T> {
  const [flagName] = flagKey.split('.', 1);
  return { flagName, ...FlagBundle.resolve(bundle, flagKey, defaultValue) };
}

/** Logs exposure for an evaluated flag: applies it (if it should be) and publishes the evaluation. */
export function exposeFlag(
  evaluation: Pick<FlagEvaluation<FlagValue>, 'flagName' | 'shouldApply' | 'variant' | 'assignmentOrigin'>,
  apply: ApplyFn | undefined,
): void {
  if (evaluation.shouldApply) apply?.(evaluation.flagName);
  if (evaluation.variant) {
    publishFlagEvaluation(`flags/${evaluation.flagName}`, evaluation.variant, evaluation.assignmentOrigin ?? '');
  }
}
