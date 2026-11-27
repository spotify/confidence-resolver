import { describe, expect, it } from 'vitest';
import { Materialization_Record } from '../proto/confidence/flags/wasm/v1/api';
import { FakeKv } from '../testutil/fake-kv';
import { encodeComponent, KvMaterializationStore, kvKey, kvPrefix } from './kv-store';

function newStore(kv = new FakeKv(), ttlSeconds?: number) {
  const pending: Promise<unknown>[] = [];
  const failures: unknown[] = [];
  const store = new KvMaterializationStore({
    kv: kv.asNamespace(),
    waitUntil: p => pending.push(p),
    ttlSeconds,
    reportFailure: e => failures.push(e),
  });
  return { store, kv, pending, failures, settle: () => Promise.all(pending) };
}

const record = (unit: string, materialization: string, rule: string, variant = '') =>
  Materialization_Record.fromPartial({ unit, materialization, rule, variant });

describe('keys', () => {
  // Ported from the Rust worker's materialization.rs: the format is what existing KV data uses.
  it.each([
    ['user_123', 'exp_abc', 'rule_1', 'mat:user_123:exp_abc:rule_1'],
    ['user:123', 'exp_abc', 'rule_1', 'mat:user%3A123:exp_abc:rule_1'],
    ['user_123', 'mat:seg/abc', 'rule_1', 'mat:user_123:mat%3Aseg/abc:rule_1'],
    ['user%3A', 'exp', 'rule', 'mat:user%253A:exp:rule'],
  ])('kvKey(%s, %s, %s) = %s', (unit, materialization, rule, key) => {
    expect(kvKey(unit, materialization, rule)).toBe(key);
  });

  it('builds prefixes', () => {
    expect(kvPrefix('user_123', 'exp_abc')).toBe('mat:user_123:exp_abc:');
    expect(kvPrefix('user:1', 'mat:x')).toBe('mat:user%3A1:mat%3Ax:');
  });

  it.each([
    ['hello_world', 'hello_world'],
    ['a:b', 'a%3Ab'],
    ['a%:b', 'a%25%3Ab'],
    ['a:b:c', 'a%3Ab%3Ac'],
  ])('encodeComponent(%s) = %s', (input, encoded) => {
    expect(encodeComponent(input)).toBe(encoded);
  });
});

describe('KvMaterializationStore', () => {
  it('reads assignments by rule', async () => {
    const { store, kv } = newStore();
    kv.data.set('mat:u1:m:r1', 'v1');
    const found = await store.read([record('u1', 'm', 'r1'), record('u2', 'm', 'r1')]);
    expect(found).toEqual([record('u1', 'm', 'r1', 'v1')]);
  });

  it('reads membership for an empty rule', async () => {
    const { store, kv } = newStore();
    kv.data.set('mat:u1:m:any-rule', 'v1');
    expect(await store.read([record('u1', 'm', ''), record('u2', 'm', '')])).toEqual([record('u1', 'm', '')]);
  });

  it('rejects when KV fails', async () => {
    const { store, kv } = newStore();
    kv.failReads = true;
    await expect(store.read([record('u1', 'm', 'r1')])).rejects.toThrow(/kv read failed/);
  });

  it('writes after the response, with the TTL, skipping empty rules', async () => {
    const { store, kv, pending, settle } = newStore(new FakeKv(), 3600);
    store.write([record('u1', 'm', 'r1', 'v1'), record('u1', 'm', '', 'v2')]);
    expect(pending).toHaveLength(1);
    await settle();
    expect(kv.puts).toEqual([{ key: 'mat:u1:m:r1', value: 'v1', options: { expirationTtl: 3600 } }]);
  });

  it('writes without expiry by default', async () => {
    const { store, kv, settle } = newStore();
    store.write([record('u1', 'm', 'r1', 'v1')]);
    await settle();
    expect(kv.puts[0]?.options).toBeUndefined();
  });

  it('schedules nothing for nothing to write', () => {
    const { store, pending } = newStore();
    store.write([record('u1', 'm', '', 'v')]);
    expect(pending).toEqual([]);
  });

  it('reports failed writes', async () => {
    const { store, kv, failures, settle } = newStore();
    kv.failPuts = true;
    store.write([record('u1', 'm', 'r1', 'v1')]);
    await settle();
    expect(failures).toHaveLength(1);
    expect(String(failures[0])).toMatch(/1 of 1 materialization writes failed/);
  });
});
