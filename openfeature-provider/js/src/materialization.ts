// The public MaterializationStore, its adapter to the module's flat records, and the hosted
// ('remote') store.

import type { MaterializationStore as HostStore } from './host/resolver';
import type { Materialization_Record } from './proto/confidence/flags/wasm/v1/api';

export namespace MaterializationStore {
  export namespace ReadOp {
    export interface Variant {
      readonly op: 'variant';
      readonly unit: string;
      readonly materialization: string;
      readonly rule: string;
    }
    export interface Inclusion {
      readonly op: 'inclusion';
      readonly unit: string;
      readonly materialization: string;
    }
  }
  export type ReadOp = ReadOp.Variant | ReadOp.Inclusion;

  export namespace ReadResult {
    export interface Variant {
      readonly op: 'variant';
      readonly unit: string;
      readonly materialization: string;
      readonly rule: string;
      readonly variant?: string;
    }
    export interface Inclusion {
      readonly op: 'inclusion';
      readonly unit: string;
      readonly materialization: string;
      readonly included: boolean;
    }
  }
  export type ReadResult = ReadResult.Inclusion | ReadResult.Variant;

  export namespace WriteOp {
    export interface Variant {
      readonly op: 'variant';
      readonly unit: string;
      readonly materialization: string;
      readonly rule: string;
      readonly variant: string;
    }
  }
  export type WriteOp = WriteOp.Variant;
}

/**
 * Interface for storing and retrieving materialization data.
 *
 * Implementations can use any storage backend (e.g., Redis, BigTable, Cassandra, DynamoDB,
 * or simple key-value stores) as long as they fulfill this contract.
 *
 * @see The README for conceptual documentation on sticky assignments and materialized segments.
 */
export interface MaterializationStore {
  /**
   * Reads materialization data for the given operations.
   *
   * For `variant` operations, returns the stored variant assignment (if any) for a unit/materialization/rule combination.
   * For `inclusion` operations, returns whether a unit is included in a materialized segment.
   *
   * @param readOps - The read operations to perform.
   * @returns Results for each operation. The order of results does not need to match the order of operations;
   *          callers match results to operations using the `unit`, `materialization`, and `op` fields.
   *          A missing result means no assignment, or not included.
   */
  readMaterializations(readOps: MaterializationStore.ReadOp[]): Promise<MaterializationStore.ReadResult[]>;

  /**
   * Persists variant assignments for sticky bucketing. The resolve doesn't wait for it.
   *
   * This method is optional. Omit it for read-only stores that only serve pre-populated
   * materialized segments without supporting runtime sticky assignment writes.
   *
   * @param writeOps - The variant assignments to persist.
   */
  writeMaterializations?(writeOps: MaterializationStore.WriteOp[]): Promise<void>;
}

/**
 * Adapts a MaterializationStore to the module's flat records: a record with a rule is a variant
 * (sticky assignment) read, one without an inclusion read. Absent results mean no assignment and
 * not included. Writes are fire-and-forget; failures go to `onWriteError`.
 */
export function adaptStore(store: MaterializationStore, onWriteError: (error: unknown) => void): HostStore {
  return {
    async read(requested) {
      const ops = requested.map(({ unit, materialization, rule }): MaterializationStore.ReadOp =>
        rule ? { op: 'variant', unit, materialization, rule } : { op: 'inclusion', unit, materialization },
      );
      const results = await store.readMaterializations(ops);
      return results.flatMap((r): Materialization_Record[] => {
        if (r.op === 'variant') {
          return r.variant
            ? [{ unit: r.unit, materialization: r.materialization, rule: r.rule, variant: r.variant }]
            : [];
        }
        return r.included ? [{ unit: r.unit, materialization: r.materialization, rule: '', variant: '' }] : [];
      });
    },
    write(assignments) {
      if (!store.writeMaterializations) return;
      const ops = assignments.map(({ unit, materialization, rule, variant }): MaterializationStore.WriteOp => ({
        op: 'variant',
        unit,
        materialization,
        rule,
        variant,
      }));
      store.writeMaterializations(ops).catch(onWriteError);
    },
  };
}

export const DEFAULT_REMOTE_STORE_URL = 'https://resolver.confidence.dev';
const READ_TIMEOUT_MS = 2_000;
const WRITE_TIMEOUT_MS = 5_000;

// Message fields (confidence.flags.resolver.v1, internal_api.proto). The five small messages are
// encoded by hand, as in the Go provider, to avoid generating the old internal protos.
const READ_REQUEST_OPS = 3; // ReadOperationsRequest.ops
const READ_OP_VARIANT = 1; // ReadOp.variant_read_op
const READ_OP_INCLUSION = 2; // ReadOp.inclusion_read_op
const READ_RESULT_RESULTS = 1; // ReadOperationsResult.results
const RESULT_VARIANT = 1; // ReadResult.variant_result (VariantData)
const RESULT_INCLUSION = 2; // ReadResult.inclusion_result (InclusionData)
const WRITE_REQUEST_OPS = 1; // WriteOperationsRequest.store_variant_op (VariantData)
const F_UNIT = 1;
const F_MATERIALIZATION = 2;
const F_RULE = 3; // VariantData.rule; InclusionData.is_included has the same number
const F_VARIANT = 4; // VariantData.variant

/** The hosted store: reads and writes materializations through Confidence over HTTP. */
export class RemoteMaterializationStore implements MaterializationStore {
  constructor(
    private readonly clientSecret: string,
    private readonly fetch: typeof globalThis.fetch = globalThis.fetch,
    private readonly baseUrl: string = DEFAULT_REMOTE_STORE_URL,
  ) {}

  async readMaterializations(ops: MaterializationStore.ReadOp[]): Promise<MaterializationStore.ReadResult[]> {
    if (ops.length === 0) return [];
    const req = new Writer();
    for (const op of ops) {
      const inner = new Writer().string(F_UNIT, op.unit).string(F_MATERIALIZATION, op.materialization);
      if (op.op === 'variant') inner.string(F_RULE, op.rule);
      const kind = op.op === 'variant' ? READ_OP_VARIANT : READ_OP_INCLUSION;
      req.bytes(READ_REQUEST_OPS, new Writer().bytes(kind, inner.finish()).finish());
    }
    const body = await this.post('readMaterializedOperations', req.finish(), READ_TIMEOUT_MS);
    const results: MaterializationStore.ReadResult[] = [];
    for (const [num, result] of fields(body)) {
      if (num !== READ_RESULT_RESULTS || typeof result === 'number') continue;
      for (const [kind, data] of fields(result)) {
        if (typeof data === 'number') continue;
        let unit = '';
        let materialization = '';
        let rule = '';
        let variant = '';
        let included = false;
        for (const [f, v] of fields(data)) {
          if (f === F_UNIT && typeof v !== 'number') unit = utf8.decode(v);
          else if (f === F_MATERIALIZATION && typeof v !== 'number') materialization = utf8.decode(v);
          else if (f === F_RULE && kind === RESULT_VARIANT && typeof v !== 'number') rule = utf8.decode(v);
          else if (f === F_RULE && kind === RESULT_INCLUSION && typeof v === 'number') included = v !== 0;
          else if (f === F_VARIANT && typeof v !== 'number') variant = utf8.decode(v);
        }
        if (kind === RESULT_VARIANT) results.push({ op: 'variant', unit, materialization, rule, variant });
        else if (kind === RESULT_INCLUSION) results.push({ op: 'inclusion', unit, materialization, included });
      }
    }
    return results;
  }

  async writeMaterializations(ops: MaterializationStore.WriteOp[]): Promise<void> {
    if (ops.length === 0) return;
    const req = new Writer();
    for (const op of ops) {
      req.bytes(
        WRITE_REQUEST_OPS,
        new Writer()
          .string(F_UNIT, op.unit)
          .string(F_MATERIALIZATION, op.materialization)
          .string(F_RULE, op.rule)
          .string(F_VARIANT, op.variant)
          .finish(),
      );
    }
    await this.post('writeMaterializedOperations', req.finish(), WRITE_TIMEOUT_MS);
  }

  private async post(method: string, body: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
    const response = await this.fetch(`${this.baseUrl}/v1/materialization:${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-protobuf', Authorization: `ClientSecret ${this.clientSecret}` },
      body: body as Uint8Array<ArrayBuffer>,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (response.status !== 200) throw new Error(`materialization ${method}: HTTP ${response.status}`);
    return bytes;
  }
}

const utf8 = new TextDecoder();
const utf8Encoder = new TextEncoder();

/** A minimal protobuf writer for length-delimited fields. */
class Writer {
  private readonly parts: number[] = [];

  string(field: number, value: string): this {
    return value === '' ? this : this.bytes(field, utf8Encoder.encode(value));
  }

  bytes(field: number, value: Uint8Array): this {
    this.varint((field << 3) | 2);
    this.varint(value.length);
    for (const b of value) this.parts.push(b);
    return this;
  }

  finish(): Uint8Array {
    return Uint8Array.from(this.parts);
  }

  private varint(n: number): void {
    while (n > 0x7f) {
      this.parts.push((n & 0x7f) | 0x80);
      n >>>= 7;
    }
    this.parts.push(n);
  }
}

const malformed = () => new Error('malformed materialization response');

/** Yields each field of a message: bytes for length-delimited fields, a number for varints. */
export function* fields(b: Uint8Array): Generator<[number, Uint8Array | number]> {
  let pos = 0;
  const varint = (): number => {
    let result = 0;
    for (let shift = 0; ; shift += 7) {
      if (pos >= b.length || shift > 63) throw malformed();
      const byte = b[pos++]!;
      // Only small values (tags, lengths, booleans) are read; keep the low bits.
      if (shift < 32) result |= (byte & 0x7f) << shift;
      if (byte < 0x80) return result >>> 0;
    }
  };
  while (pos < b.length) {
    const tag = varint();
    const num = tag >>> 3;
    switch (tag & 7) {
      case 0:
        yield [num, varint()];
        break;
      case 1:
        pos += 8;
        break;
      case 2: {
        const len = varint();
        if (pos + len > b.length) throw malformed();
        yield [num, b.subarray(pos, pos + len)];
        pos += len;
        break;
      }
      case 5:
        pos += 4;
        break;
      default:
        throw malformed();
    }
    if (pos > b.length) throw malformed();
  }
}
