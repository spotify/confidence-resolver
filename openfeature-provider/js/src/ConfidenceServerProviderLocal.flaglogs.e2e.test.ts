import { describe, expect, it } from 'vitest';
import { ConfidenceServerProviderLocal } from './ConfidenceServerProviderLocal';
import { DEFAULT_INGEST_URL } from './ingest/shipper';

/** Verifies that flag logs are accepted by the real ingestion backend. */
describe('WriteFlagLogs Backend E2E tests', () => {
  it('should successfully send WriteFlagLogs to real backend with no errors', async () => {
    const statuses: number[] = [];
    const capture: typeof fetch = async (input, init) => {
      const response = await fetch(input, init);
      if (String(input) === DEFAULT_INGEST_URL) statuses.push(response.status);
      return response;
    };
    const provider = new ConfidenceServerProviderLocal({
      flagClientSecret: process.env.CONFIDENCE_CLIENT_SECRET!,
      encryptionKey: process.env.CONFIDENCE_CLIENT_ENCRYPTION_KEY!,
      fetch: capture,
    });
    await provider.initialize();

    const details = await provider.resolveBooleanEvaluation('web-sdk-e2e-flag.bool', true, {
      targetingKey: 'test-a',
      sticky: false,
    });
    expect(details.value).toBeFalsy();

    // Close flushes the buffered logs and waits for their delivery.
    await provider.onClose();
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every(s => s === 200)).toBe(true);
  });
});
