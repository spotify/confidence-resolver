import { OpenFeature, type EvaluationContext } from '@openfeature/server-sdk';
import * as FlagBundle from '../flag-bundle';
import { ErrorCode } from '../types';
import { openResolveToken, sealResolveToken } from './token';
import type { ConfidencePageProps, ConfidenceProvider, FlagBundle as FlagBundleType } from './types';
const MAX_FLAG_NAME_LENGTH = 256;

const PROVIDER_NAME = 'ConfidenceServerProviderLocal';

/**
 * Resolves the OpenFeature provider and narrows it to a Confidence provider.
 * Returns `null` if the registered provider is not a `ConfidenceServerProviderLocal`
 * — the user is expected to register one (typically in `instrumentation.ts`).
 *
 * Mirrors `isConfidenceServerProviderLocal` from the App Router integration.
 */
export function getConfidenceProvider(providerName?: string): ConfidenceProvider | null {
  const provider = providerName ? OpenFeature.getProvider(providerName) : OpenFeature.getProvider();
  if (provider?.metadata?.name !== PROVIDER_NAME) return null;
  return provider as ConfidenceProvider;
}

/**
 * Where flags are resolved and exposure is logged. The default is the registered
 * `ConfidenceServerProviderLocal` (Node). Runtimes that can't compile wasm at runtime, such as
 * Cloudflare Workers, pass one that calls a remote resolver instead (see `confidenceClientBackend`).
 */
export interface ConfidenceBackend {
  /** Resolve without logging exposure: the bundle's resolveToken is applied later. */
  resolve(context: EvaluationContext, flags: string[]): Promise<FlagBundleType>;
  /** Log exposure for one flag. Must not throw; failures are the backend's to log. */
  apply(resolveToken: string, flagName: string): void;
}

export interface BackendOptions {
  /** Use a non-default OpenFeature provider by name (ignored with `backend`). */
  providerName?: string;
  /** Resolve and apply through this backend instead of the registered local provider. */
  backend?: ConfidenceBackend;
}

function selectBackend({ backend, providerName }: BackendOptions): ConfidenceBackend | null {
  if (backend) return backend;
  const provider = getConfidenceProvider(providerName);
  if (!provider) return null;
  return {
    resolve: (context, flags) => provider.resolve(context, flags),
    apply: (resolveToken, flagName) => provider.applyFlag(resolveToken, flagName),
  };
}

function providerMissingBundle(providerName?: string): ConfidencePageProps {
  return FlagBundle.error(
    ErrorCode.GENERAL,
    `OpenFeature provider${
      providerName ? ` "${providerName}"` : ''
    } is not a ConfidenceServerProviderLocal. Register one with OpenFeature.setProviderAndWait at server startup (in Next.js: instrumentation.ts).`,
  );
}

/**
 * Low-level: resolve flags into a `ConfidencePageProps` payload. Use this if
 * you want flag resolution outside the `withConfidence` flow (e.g. inside a
 * custom decorator, or another framework's loader).
 */
export async function resolveConfidence(
  context: EvaluationContext,
  opts: BackendOptions & { flags?: string[] } = {},
): Promise<ConfidencePageProps> {
  const backend = selectBackend(opts);
  if (!backend) return providerMissingBundle(opts.providerName);
  const bundle = await backend.resolve(context, opts.flags ?? []);
  // Replace the raw resolveToken in place with its sealed (AES-GCM) form.
  // The apply endpoint opens it; the client never sees the raw value.
  return { ...bundle, resolveToken: await sealResolveToken(bundle.resolveToken) };
}

/**
 * Framework-free core of the apply endpoint: validates the POST body, opens the
 * sealed token and logs exposure. Returns the HTTP status the endpoint should send.
 */
export async function applySealedToken(body: unknown, opts: BackendOptions = {}): Promise<204 | 400 | 503> {
  const { resolveToken, flagName } = (body ?? {}) as { resolveToken?: unknown; flagName?: unknown };
  if (typeof resolveToken !== 'string' || typeof flagName !== 'string') return 400;
  if (flagName.length === 0 || flagName.length > MAX_FLAG_NAME_LENGTH) return 400;

  const backend = selectBackend(opts);
  if (!backend) return 503;

  let openedToken: string;
  try {
    openedToken = await openResolveToken(resolveToken);
  } catch {
    return 400;
  }

  // Error bundles carry an empty resolveToken (see FlagBundle.error); skip
  // applyFlag in that case to match the App Router's `!bundle.errorCode` gate.
  // applyFlag logs and swallows its own failures, so exposure loss shows in server logs, not here.
  if (openedToken) backend.apply(openedToken, flagName);
  return 204;
}
