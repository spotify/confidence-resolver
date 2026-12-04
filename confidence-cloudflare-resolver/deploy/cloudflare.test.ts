import { expect, it } from 'vitest';
import { cloudflareApi } from './cloudflare';

it.each([
  ['plain_text', 'stored-hash'],
  ['secret_text', undefined],
])('reads the config fingerprint from a %s binding only if it is plaintext', async (type, expected) => {
  const api = cloudflareApi('test-token', async () =>
    Response.json({
      result: {
        bindings: [
          { name: 'DEPLOY_CONFIG_HASH', type, text: 'stored-hash' },
          { name: 'RESOLVE_TOKEN_ENCRYPTION_KEY', type: 'secret_text' },
        ],
      },
    }),
  );
  expect(await api.workerSettings('account', 'worker')).toEqual({ keyBinding: 'secret', deployConfigHash: expected });
});
