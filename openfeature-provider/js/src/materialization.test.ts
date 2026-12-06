import { describe, expect, it } from 'vitest';
import { adaptStore, fields, type MaterializationStore, RemoteMaterializationStore } from './materialization';

// Builds protobuf bytes for the fake server's responses.
const enc = new TextEncoder();
const varint = (n: number): number[] => {
  const out: number[] = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  out.push(n);
  return out;
};
const bytes = (field: number, value: number[] | string): number[] => {
  const v = typeof value === 'string' ? [...enc.encode(value)] : value;
  return [...varint((field << 3) | 2), ...varint(v.length), ...v];
};
const bool = (field: number, value: boolean): number[] => [...varint(field << 3), value ? 1 : 0];
const text = (b: Uint8Array | number) => new TextDecoder().decode(b as Uint8Array);

function server(response: number[], status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(new Uint8Array(response), { status });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, calls };
}

describe('RemoteMaterializationStore', () => {
  it('encodes read ops and decodes both result kinds', async () => {
    const response = [
      ...bytes(1, bytes(1, [...bytes(1, 'u1'), ...bytes(2, 'm1'), ...bytes(3, 'r1'), ...bytes(4, 'v1')])),
      ...bytes(1, bytes(2, [...bytes(1, 'u1'), ...bytes(2, 'm2'), ...bool(3, true)])),
    ];
    const { fetch, calls } = server(response);
    const store = new RemoteMaterializationStore('secret', fetch, 'https://store.test');
    const results = await store.readMaterializations([
      { op: 'variant', unit: 'u1', materialization: 'm1', rule: 'r1' },
      { op: 'inclusion', unit: 'u1', materialization: 'm2' },
    ]);
    expect(results).toEqual([
      { op: 'variant', unit: 'u1', materialization: 'm1', rule: 'r1', variant: 'v1' },
      { op: 'inclusion', unit: 'u1', materialization: 'm2', included: true },
    ]);
    expect(calls[0]!.url).toBe('https://store.test/v1/materialization:readMaterializedOperations');
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('ClientSecret secret');

    // ReadOperationsRequest.ops (3) → ReadOp.{variant_read_op (1), inclusion_read_op (2)}
    const ops = [...fields(calls[0]!.init.body as Uint8Array)];
    expect(ops.map(([n]) => n)).toEqual([3, 3]);
    const [variant, inclusion] = ops.map(([, v]) => [...fields(v as Uint8Array)][0]!);
    expect(variant![0]).toBe(1);
    expect([...fields(variant![1] as Uint8Array)].map(([n, v]) => [n, text(v)])).toEqual([
      [1, 'u1'],
      [2, 'm1'],
      [3, 'r1'],
    ]);
    expect(inclusion![0]).toBe(2);
  });

  it('encodes write ops as VariantData', async () => {
    const { fetch, calls } = server([]);
    await new RemoteMaterializationStore('secret', fetch, 'https://store.test').writeMaterializations([
      { op: 'variant', unit: 'u1', materialization: 'm1', rule: 'r1', variant: 'v1' },
    ]);
    expect(calls[0]!.url).toBe('https://store.test/v1/materialization:writeMaterializedOperations');
    const [[num, data]] = [...fields(calls[0]!.init.body as Uint8Array)] as [[number, Uint8Array]];
    expect(num).toBe(1);
    expect([...fields(data)].map(([n, v]) => [n, text(v)])).toEqual([
      [1, 'u1'],
      [2, 'm1'],
      [3, 'r1'],
      [4, 'v1'],
    ]);
  });

  it('fails on a non-200 status without echoing the secret', async () => {
    const { fetch } = server([], 503);
    const error = await new RemoteMaterializationStore('secret', fetch)
      .readMaterializations([{ op: 'inclusion', unit: 'u', materialization: 'm' }])
      .catch((e: unknown) => e as Error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('HTTP 503');
    expect((error as Error).message).not.toContain('secret');
  });

  it('rejects a malformed response', async () => {
    const { fetch } = server([0x0a, 0x05, 0x01]);
    await expect(
      new RemoteMaterializationStore('s', fetch).readMaterializations([
        { op: 'inclusion', unit: 'u', materialization: 'm' },
      ]),
    ).rejects.toThrow(/malformed/);
  });
});

describe('adaptStore', () => {
  it('maps records to ops and back, dropping absent results', async () => {
    const store: MaterializationStore = {
      async readMaterializations() {
        return [
          { op: 'variant', unit: 'u', materialization: 'm1', rule: 'r', variant: 'v' },
          { op: 'variant', unit: 'u', materialization: 'm2', rule: 'r' },
          { op: 'inclusion', unit: 'u', materialization: 'm3', included: true },
          { op: 'inclusion', unit: 'u', materialization: 'm4', included: false },
        ];
      },
    };
    const records = await adaptStore(store, () => {}).read([]);
    expect(records).toEqual([
      { unit: 'u', materialization: 'm1', rule: 'r', variant: 'v' },
      { unit: 'u', materialization: 'm3', rule: '', variant: '' },
    ]);
  });

  it('reports a failed write without throwing', async () => {
    const errors: unknown[] = [];
    const store: MaterializationStore = {
      readMaterializations: async () => [],
      writeMaterializations: async () => {
        throw new Error('down');
      },
    };
    adaptStore(store, e => errors.push(e)).write([{ unit: 'u', materialization: 'm', rule: 'r', variant: 'v' }]);
    await new Promise(r => setTimeout(r, 0));
    expect(String(errors[0])).toMatch(/down/);
  });
});
