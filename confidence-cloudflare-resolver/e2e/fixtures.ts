// What the e2e credential's flags are set up to return. The other providers' e2e tests use the
// same flags and units.

import { kvKey } from '../worker/materialization/kv-store';

/**
 * `web-sdk-e2e-flag` has a running experiment with paused intake and a sticky assignment for
 * test-3. The other providers read that assignment from Confidence's store; here it is seeded in
 * local KV, under the materialization and rule the module asks for.
 */
export const STICKY = {
  unit: 'test-3',
  variant: 'flags/web-sdk-e2e-flag/variants/sticky',
  kv: [
    kvKey(
      'test-3',
      'materializedSegments/f631653471726c64e3858c4eac737f02',
      'flags/web-sdk-e2e-flag/rules/td8xz5l9nhiq0wtypi85',
    ),
    'flags/web-sdk-e2e-flag/variants/sticky',
  ] as const,
};
