import type { NextApiHandler } from 'next';
import { applySealedToken } from './common';

export interface ApplyHandlerOptions {
  /** Use a non-default OpenFeature provider by name. */
  providerName?: string;
}

/**
 * Builds the POST handler that the client `ConfidenceBundleProvider` calls to
 * fire exposure events. Mount it at `/api/confidence/apply` (or pass a custom
 * `apiPath` to `ConfidenceBundleProvider` if you mount it elsewhere).
 *
 * @example
 * // pages/api/confidence/apply.ts
 * import { applyHandler } from '@spotify-confidence/openfeature-server-provider-local/pages-router/api';
 * export default applyHandler();
 */
export function applyHandler(opts: ApplyHandlerOptions = {}): NextApiHandler {
  return async (req, res) => {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      res.status(405).end();
      return;
    }
    res.status(await applySealedToken(req.body, opts.providerName)).end();
  };
}
