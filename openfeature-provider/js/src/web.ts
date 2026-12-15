import { applySealedToken } from './pages-router/common';

// Framework-agnostic server entry: Web-standard Request/Response only, no Next.js.
// Works in React Router actions, TanStack Start server routes, Hono, Remix, etc.
export { resolveConfidence } from './pages-router/common';
export type { ConfidencePageProps } from './pages-router/types';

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

export interface ApplyRequestOptions {
  /** Use a non-default OpenFeature provider by name. */
  providerName?: string;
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
  return new Response(null, { status: await applySealedToken(body, opts.providerName) });
}
