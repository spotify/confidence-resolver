// End-to-end: the Worker as the deployer image builds it, under wrangler dev, with the e2e
// credential's real module and real ingestion. The cases follow the JS and Go providers' e2e tests,
// minus the provider-side evaluation (dot paths, defaults, type coercion): the Worker returns raw
// resolves. The remote materialization store doesn't exist here: sticky assignments come from KV, and
// a second Worker without the KV binding checks what happens without them.

import { readFile } from 'node:fs/promises';
import { describe, expect, inject, it } from 'vitest';
import { STICKY } from './fixtures';

const url = inject('workerUrl');
const clientSecret = inject('clientSecret');

interface ResolvedFlag {
  flag: string;
  variant: string;
  value?: Record<string, unknown>;
  reason: string;
  shouldApply: boolean;
  assignmentOrigin?: string;
}

async function resolve(flags: string[], evaluationContext: Record<string, unknown>, apply = false, base = url) {
  const response = await fetch(`${base}/v1/flags:resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ flags: flags.map(f => `flags/${f}`), evaluationContext, clientSecret, apply }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as { resolvedFlags: ResolvedFlag[]; resolveToken?: string; resolveId: string };
}

async function resolveOne(flag: string, evaluationContext: Record<string, unknown>, base = url) {
  const { resolvedFlags } = await resolve([flag], evaluationContext, false, base);
  expect(resolvedFlags).toHaveLength(1);
  return resolvedFlags[0]!;
}

describe('state:etag', () => {
  it('answers with the built module, warmed', async () => {
    const response = await fetch(`${url}/v1/state:etag`);
    expect(response.status).toBe(200);
    const state = (await response.json()) as { etag: string; version: string; memoryBytes: number };
    expect(state.etag).toMatch(/^".+"$/);
    expect(state.version).toBe('e2e');
    expect(state.memoryBytes).toBeGreaterThan(0);
  });
});

describe('resolve', () => {
  it('resolves every value of the e2e flag for test-a', async () => {
    expect(await resolveOne('web-sdk-e2e-flag', { targeting_key: 'test-a', sticky: false })).toMatchObject({
      flag: 'flags/web-sdk-e2e-flag',
      variant: 'flags/web-sdk-e2e-flag/variants/control',
      reason: 'RESOLVE_REASON_MATCH',
      shouldApply: true,
      assignmentOrigin: 'flags/web-sdk-e2e-flag/rules/zphggscnfdpvcp4jy5ui',
      value: {
        bool: false,
        int: 3,
        double: 3.5,
        str: 'control',
        obj: { int: 4, str: 'obj control', bool: false, double: 3.6, 'obj-obj': {} },
      },
    });
  });

  it('decides materialized segment membership from the module alone', async () => {
    const included = await resolveOne('custom-targeted-flag', { user_id: 'user-a' });
    expect(included.variant).toBe('flags/custom-targeted-flag/variants/cake-exclamation');
    const excluded = await resolveOne('custom-targeted-flag', { user_id: 'user-x' });
    expect(excluded.variant).toBe('flags/custom-targeted-flag/variants/default');
  });

  it('serves a sticky assignment from KV', async () => {
    const flag = await resolveOne('web-sdk-e2e-flag', { targeting_key: STICKY.unit, sticky: true });
    expect(flag.variant).toBe(STICKY.variant);
    expect(flag.value?.double).toBe(99.99);
    expect(flag.reason).toBe('RESOLVE_REASON_MATCH');
  });

  it('accepts its own resolve token in flags:apply', async () => {
    const resolved = await resolve(['web-sdk-e2e-flag'], { targeting_key: 'test-a', sticky: false });
    expect(resolved.resolveToken).toBeTruthy();
    const now = new Date().toISOString();
    const response = await fetch(`${url}/v1/flags:apply`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        flags: [{ flag: 'flags/web-sdk-e2e-flag', applyTime: now }],
        clientSecret,
        resolveToken: resolved.resolveToken,
        sendTime: now,
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
  });

  it('rejects an unknown client secret', async () => {
    const response = await fetch(`${url}/v1/flags:resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ flags: ['flags/web-sdk-e2e-flag'], clientSecret: 'not-the-secret', apply: false }),
    });
    expect(response.status).toBe(401);
  });
});

describe('without KV', () => {
  const noKv = inject('noKvWorkerUrl');

  it('fails flags that need sticky assignments', async () => {
    const flag = await resolveOne('web-sdk-e2e-flag', { targeting_key: STICKY.unit, sticky: true }, noKv);
    expect(flag.reason).toBe('RESOLVE_REASON_MATERIALIZATION_NOT_SUPPORTED');
    expect(flag.variant ?? '').toBe('');
    expect(flag.value).toBeUndefined();
  });

  it('resolves the same flag when it needs no sticky assignment', async () => {
    const flag = await resolveOne('web-sdk-e2e-flag', { targeting_key: 'test-a', sticky: false }, noKv);
    expect(flag.variant).toBe('flags/web-sdk-e2e-flag/variants/control');
  });

  it('still decides materialized segment membership from the module', async () => {
    const included = await resolveOne('custom-targeted-flag', { user_id: 'user-a' }, noKv);
    expect(included.variant).toBe('flags/custom-targeted-flag/variants/cake-exclamation');
    const excluded = await resolveOne('custom-targeted-flag', { user_id: 'user-x' }, noKv);
    expect(excluded.variant).toBe('flags/custom-targeted-flag/variants/default');
  });
});

describe('flag logs', () => {
  it('reach ingestion, which accepts them', { timeout: 30_000 }, async () => {
    await resolve(['web-sdk-e2e-flag'], { targeting_key: 'test-a', sticky: false }, true);
    let statuses: number[] = [];
    for (let i = 0; i < 100 && statuses.length === 0; i++) {
      await new Promise(r => setTimeout(r, 200));
      statuses = (await (await fetch(`${inject('ingestUrl')}/__statuses`)).json()) as number[];
    }
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.every(s => s === 200)).toBe(true);
    for (const log of inject('workerLogs')) expect(await readFile(log, 'utf8')).not.toContain('confidence resolver:');
  });
});
