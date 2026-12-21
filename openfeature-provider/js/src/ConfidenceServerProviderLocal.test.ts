import type { JsonObject } from '@openfeature/server-sdk';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfidenceServerProviderLocal, type ProviderOptions } from './ConfidenceServerProviderLocal';
import { ErrorCode } from './types';
import type { MaterializationStore } from './materialization';
import { Backend } from './testutil/backend';

const providers: ConfidenceServerProviderLocal[] = [];
afterEach(async () => {
  await Promise.all(providers.splice(0).map(p => p.onClose()));
});

function newProvider(backend: Backend, options: Partial<ProviderOptions> = {}) {
  const { clientSecret, encryptionKey, ...endpoints } = backend.options();
  const provider = new ConfidenceServerProviderLocal({
    flagClientSecret: clientSecret,
    encryptionKey,
    initializeTimeout: 1_000,
    ...endpoints,
    ...options,
  });
  providers.push(provider);
  return provider;
}

async function ready(module = 'basic-st', options: Partial<ProviderOptions> = {}) {
  const backend = new Backend();
  await backend.publish(module);
  const provider = newProvider(backend, options);
  await provider.initialize();
  return { backend, provider };
}

/** A store answering inclusion reads with `included`, recording writes. */
function memoryStore(included: boolean) {
  const reads: MaterializationStore.ReadOp[] = [];
  const writes: MaterializationStore.WriteOp[] = [];
  const store: MaterializationStore = {
    async readMaterializations(ops) {
      reads.push(...ops);
      return ops.map(op => (op.op === 'inclusion' ? { ...op, included } : { ...op, variant: undefined }));
    },
    async writeMaterializations(ops) {
      writes.push(...ops);
    },
  };
  return { store, reads, writes };
}

describe('ConfidenceServerProviderLocal', () => {
  it('evaluates values, nested paths and the variant', async () => {
    const { provider } = await ready();
    expect(provider.status).toBe('READY');
    const ctx = { targetingKey: 'u1' };
    expect(await provider.resolveBooleanEvaluation('plain.enabled', false, ctx)).toMatchObject({
      value: true,
      reason: 'TARGETING_MATCH',
      variant: 'flags/plain/variants/on',
    });
    expect((await provider.resolveStringEvaluation('plain.nested.label', '', ctx)).value).toBe('inner');
    expect((await provider.resolveNumberEvaluation('plain.count', 0, ctx)).value).toBe(42);
    expect((await provider.resolveObjectEvaluation('plain', {}, ctx)).value).toMatchObject({ ratio: 0.5 });
  });

  it('matches integral number defaults to int and double fields, fractional ones only to doubles', async () => {
    const { provider } = await ready();
    const ctx = { targetingKey: 'u1' };
    expect((await provider.resolveNumberEvaluation('plain.count', 0, ctx)).value).toBe(42);
    expect((await provider.resolveNumberEvaluation('plain.ratio', 0, ctx)).value).toBe(0.5);
    expect(await provider.resolveNumberEvaluation('plain.count', 0.5, ctx)).toMatchObject({
      value: 0.5,
      errorCode: ErrorCode.TYPE_MISMATCH,
    });
  });

  it('checks an object default field by field', async () => {
    const { provider } = await ready();
    const ctx = { targetingKey: 'u1' };
    expect((await provider.resolveObjectEvaluation('plain', { enabled: false }, ctx)).value).toMatchObject({
      enabled: true,
      count: 42,
    });
    // A declared field of the wrong type is a mismatch; a field the flag schema does not declare
    // is skipped and filled from the default (state-to-wasm #151, plans/wasm-evaluate.md).
    expect((await provider.resolveObjectEvaluation('plain', { enabled: 'x' } as JsonObject, ctx)).errorCode).toBe(
      ErrorCode.TYPE_MISMATCH,
    );
    const kept = await provider.resolveObjectEvaluation('plain', { missing: 1 } as JsonObject, ctx);
    expect(kept.errorCode).toBeUndefined();
    // The undeclared field falls to the merge: the caller's default value survives alongside the
    // flag's own fields.
    expect(kept.value).toMatchObject({ missing: 1, enabled: true, count: 42 });
  });

  it('reports type mismatches and unknown flags with the default', async () => {
    const { provider } = await ready();
    const ctx = { targetingKey: 'u1' };
    expect(await provider.resolveNumberEvaluation('plain.message', 7, ctx)).toMatchObject({
      value: 7,
      errorCode: ErrorCode.TYPE_MISMATCH,
    });
    expect(await provider.resolveBooleanEvaluation('missing', true, ctx)).toMatchObject({
      value: true,
      errorCode: ErrorCode.FLAG_NOT_FOUND,
    });
  });

  it('logs an exposure per evaluation, and none with _confidence_skip_apply', async () => {
    const { backend, provider } = await ready('basic-st', { exposureMode: 'ALL' });
    await provider.resolveBooleanEvaluation('plain.enabled', false, { targetingKey: 'u1' });
    await provider.resolveBooleanEvaluation('plain.enabled', false, {
      targetingKey: 'u2',
      _confidence_skip_apply: true,
    });
    await provider.onClose();
    expect(backend.assigned()).toBe(1);
  });

  it('delivers tracked events with the flag logs', async () => {
    const { backend, provider } = await ready();
    provider.track('purchased', { targetingKey: 'user-1', email: 'user@example.com' }, { value: 9.99, sku: 'abc' });
    provider.track('seen-page', { targetingKey: 'u2' }, { value: 0 });
    await provider.onClose();
    const records = backend.ingested.flatMap(i => i.request.trackedEvents ?? []);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      context: { targeting_key: 'user-1', email: 'user@example.com' },
      events: [{ eventDefinition: 'eventDefinitions/purchased', payload: { value: 9.99, sku: 'abc' } }],
    });
    expect(records[1]).toMatchObject({
      context: { targeting_key: 'u2' },
      events: [{ eventDefinition: 'eventDefinitions/seen-page', payload: { value: 0 } }],
    });
  });

  it('tracks without context or details', async () => {
    const { backend, provider } = await ready();
    provider.track('background-tick');
    await provider.onClose();
    const records = backend.ingested.flatMap(i => i.request.trackedEvents ?? []);
    expect(records).toHaveLength(1);
    expect(records[0]!.events[0]).toMatchObject({ eventDefinition: 'eventDefinitions/background-tick' });
  });

  it('resolves a bundle without applying, and applies it from the token later', async () => {
    const { backend, provider } = await ready();
    const bundle = await provider.resolve({ targetingKey: 'u1' }, ['plain']);
    expect(bundle.flags['plain']?.value).toMatchObject({ enabled: true });
    expect(bundle.resolveToken).not.toBe('');
    await provider.onClose();
    expect(backend.assigned()).toBe(0);

    const second = await ready();
    const token = (await second.provider.resolve({ targetingKey: 'u1' }, ['plain'])).resolveToken;
    second.provider.applyFlag(token, 'plain');
    await second.provider.onClose();
    expect(second.backend.assigned()).toBe(1);
  });

  it('errors flags that need materializations when no store is configured', async () => {
    const { provider } = await ready();
    expect(await provider.resolveNumberEvaluation('sticky.value', 0, { targetingKey: 'u1' })).toMatchObject({
      value: 0,
      reason: 'ERROR',
      errorCode: ErrorCode.GENERAL,
    });
  });

  it.each([
    [true, 99.99],
    [false, 1],
  ])('reads inclusion from the store (included: %s)', async (included, expected) => {
    const { store, reads } = memoryStore(included);
    const { provider } = await ready('basic-st', { materializationStore: store });
    expect((await provider.resolveNumberEvaluation('sticky.value', 0, { targetingKey: 'u1' })).value).toBe(expected);
    expect(reads).toContainEqual({ op: 'inclusion', unit: 'u1', materialization: 'materializedSegments/sticky' });
  });

  it('writes the assignments the module makes to the store', async () => {
    const { store, writes } = memoryStore(false);
    const { provider } = await ready('intake-st', { materializationStore: store });
    const details = await provider.resolveObjectEvaluation('intake', {}, { targetingKey: 'u1' });
    expect(details.errorCode).toBeUndefined();
    await new Promise(r => setTimeout(r, 0));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ op: 'variant', unit: 'u1', materialization: 'materializedSegments/intake' });
  });

  it('is FATAL and throws on a rejected credential', async () => {
    const backend = new Backend();
    backend.fail(403);
    const provider = newProvider(backend);
    await expect(provider.initialize()).rejects.toMatchObject({ code: ErrorCode.PROVIDER_FATAL });
    expect(provider.status).toBe('FATAL');
    expect((await provider.resolveBooleanEvaluation('plain.enabled', false, {})).errorCode).toBe(
      ErrorCode.PROVIDER_FATAL,
    );
  });

  it('times out to ERROR, serves defaults, then emits PROVIDER_READY once a module loads', async () => {
    const backend = new Backend();
    backend.fail(503);
    const provider = newProvider(backend, { initializeTimeout: 30, statePollInterval: 1_000 });
    let readyEvents = 0;
    provider.events.addHandler('PROVIDER_READY' as never, () => void readyEvents++);
    await expect(provider.initialize()).rejects.toMatchObject({ code: ErrorCode.PROVIDER_NOT_READY });
    expect(provider.status).toBe('ERROR');
    expect(await provider.resolveBooleanEvaluation('plain.enabled', false, { targetingKey: 'u1' })).toMatchObject({
      value: false,
      errorCode: ErrorCode.PROVIDER_NOT_READY,
    });
    await backend.publish('basic-st');
    await new Promise(r => setTimeout(r, 1_100));
    expect(readyEvents).toBe(1);
    expect(provider.status).toBe('READY');
  });

  it('rejects initialize at the deadline while the fetch is in flight, then emits one PROVIDER_READY', async () => {
    const backend = new Backend();
    await backend.publish('basic-st');
    let release!: () => void;
    backend.cdnGate = new Promise(r => (release = r));
    const provider = newProvider(backend, { initializeTimeout: 50 });
    let readyEvents = 0;
    provider.events.addHandler('PROVIDER_READY' as never, () => void readyEvents++);
    const started = Date.now();
    await expect(provider.initialize()).rejects.toMatchObject({ code: ErrorCode.PROVIDER_NOT_READY });
    expect(Date.now() - started).toBeLessThan(500);
    release();
    await new Promise(r => setTimeout(r, 50));
    expect(readyEvents).toBe(1);
    expect(provider.status).toBe('READY');
  });

  it('rejects malformed options at construction', () => {
    const backend = new Backend();
    expect(() => newProvider(backend, { encryptionKey: 'abc' })).toThrow(/64 hexadecimal/);
    expect(() => newProvider(backend, { statePollInterval: 10 })).toThrow(/statePollInterval/);
  });

  it('exposes metrics once a module is loaded', async () => {
    const { provider } = await ready();
    expect(typeof provider.getPrometheusMetrics()).toBe('string');
  });
});
