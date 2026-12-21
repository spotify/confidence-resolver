import type { EvaluationContext } from '@openfeature/server-sdk';
import { applySealedToken, type BackendOptions, type ConfidenceBackend } from './pages-router/common';
import type { FlagBundle } from './pages-router/types';

// Framework-agnostic server entry: Web-standard Request/Response only, no Next.js.
// Works in React Router actions, TanStack Start server routes, Hono, Remix, etc.
export { resolveConfidence } from './pages-router/common';
export type { ConfidencePageProps } from './pages-router/types';
export type { ConfidenceBackend } from './pages-router/common';

// A real body is a sealed token (~0.5 KB) and a flag name.
const MAX_BODY_BYTES = 8 * 1024;

// Reads at most `limit` bytes and stops as soon as the body is larger, so an oversized or chunked
// body (no Content-Length) is never buffered in full. Returns null when the limit is exceeded.
async function readTextWithLimit(request: Request, limit: number): Promise<string | null> {
  if (Number(request.headers.get('content-length') ?? 0) > limit) return null;
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export type ApplyRequestOptions = BackendOptions;

/**
 * The parts of `ConfidenceClient` from `@spotify-confidence/sdk` that a backend needs (typed here,
 * so this package doesn't depend on that one).
 */
// The SDK types errorCode as a string union with codes this package's enum lacks (e.g. TIMEOUT).
type RemoteFlagBundle = Omit<FlagBundle, 'flags' | 'errorCode'> & {
  errorCode?: string;
  flags: Record<
    string,
    (Omit<NonNullable<FlagBundle['flags'][string]>, 'errorCode'> & { errorCode?: string }) | undefined
  >;
};

export interface RemoteResolverClient {
  resolve(
    flagNames: string[],
    context: Record<string, unknown>,
    options?: { apply?: boolean; signal?: AbortSignal },
  ): Promise<RemoteFlagBundle>;
  apply(resolveToken: string, flagNames: string | string[]): Promise<unknown>;
}

export interface RemoteBackendOptions {
  /** Keeps the apply call alive after the response is sent, e.g. `p => ctx.waitUntil(p)` on Workers. */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Resolve deadline in ms; on timeout the bundle is an error bundle and flags return defaults. Default 1000. */
  resolveTimeoutMs?: number;
}

/**
 * A backend on a remote resolver, for runtimes that can't run the local provider (Cloudflare
 * Workers): the Confidence resolver Worker through a service binding, or the hosted resolver.
 *
 * @example Cloudflare Worker
 * const client = new ConfidenceClient({ flagClientSecret: env.CONFIDENCE_CLIENT_SECRET, fetch: (...a) => env.CONFIDENCE.fetch(...a) });
 * const backend = confidenceClientBackend(client, { waitUntil: p => ctx.waitUntil(p) });
 * await resolveConfidence({ targetingKey: userId }, { backend });
 */
export function confidenceClientBackend(
  client: RemoteResolverClient,
  { waitUntil, resolveTimeoutMs = 1000 }: RemoteBackendOptions = {},
): ConfidenceBackend {
  return {
    resolve: ({ targetingKey, ...rest }: EvaluationContext, flags) =>
      client.resolve(
        flags,
        { targeting_key: targetingKey, ...rest },
        {
          apply: false,
          signal: AbortSignal.timeout(resolveTimeoutMs),
        },
      ) as Promise<FlagBundle>, // unknown error codes pass through as strings
    apply: (resolveToken, flagName) => {
      const done = client.apply(resolveToken, flagName);
      waitUntil?.(done);
    },
  };
}

/**
 * Handles the POST that `<ConfidenceBundleProvider>` sends to log exposure.
 *
 * @example React Router (app/routes/api.confidence.apply.ts)
 * export const action = ({ request }) => handleApplyRequest(request);
 */
export async function handleApplyRequest(request: Request, opts: ApplyRequestOptions = {}): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { Allow: 'POST' } });
  }
  const text = await readTextWithLimit(request, MAX_BODY_BYTES);
  if (text === null) {
    return new Response(null, { status: 413 });
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return new Response(null, { status: 400 });
  }
  return new Response(null, { status: await applySealedToken(body, opts) });
}
