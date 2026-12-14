import { OpenFeature, type EvaluationContext } from '@openfeature/server-sdk';
import * as FlagBundle from '../flag-bundle';
import { ErrorCode } from '../types';
import { openResolveToken, sealResolveToken } from './token';
import type { ConfidencePageProps, ConfidenceProvider } from './types';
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
  opts: { flags?: string[]; providerName?: string } = {},
): Promise<ConfidencePageProps> {
  const provider = getConfidenceProvider(opts.providerName);
  if (!provider) return providerMissingBundle(opts.providerName);
  const bundle = await provider.resolve(context, opts.flags ?? []);
  // Replace the raw resolveToken in place with its sealed (AES-GCM) form.
  // The apply endpoint opens it; the client never sees the raw value.
  return { ...bundle, resolveToken: await sealResolveToken(bundle.resolveToken) };
}

/**
 * Framework-free core of the apply endpoint: validates the POST body, opens the
 * sealed token and logs exposure. Returns the HTTP status the endpoint should send.
 */
export async function applySealedToken(body: unknown, providerName?: string): Promise<204 | 400 | 503> {
  const { resolveToken, flagName } = (body ?? {}) as { resolveToken?: unknown; flagName?: unknown };
  if (typeof resolveToken !== 'string' || typeof flagName !== 'string') return 400;
  if (flagName.length === 0 || flagName.length > MAX_FLAG_NAME_LENGTH) return 400;

  const provider = getConfidenceProvider(providerName);
  if (!provider) return 503;

  let openedToken: string;
  try {
    openedToken = await openResolveToken(resolveToken);
  } catch {
    return 400;
  }

  // Error bundles carry an empty resolveToken (see FlagBundle.error); skip
  // applyFlag in that case to match the App Router's `!bundle.errorCode` gate.
  // applyFlag logs and swallows its own failures, so exposure loss shows in server logs, not here.
  if (openedToken) provider.applyFlag(openedToken, flagName);
  return 204;
}
