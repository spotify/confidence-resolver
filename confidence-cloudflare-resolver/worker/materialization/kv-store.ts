// Sticky assignments in Workers KV, in the Rust worker's format so existing assignments carry over:
// one key per assignment, `mat:{unit}:{materialization}:{rule}`, holding the variant. Components
// are percent-encoded for `%` and `:`.

import type { Materialization_Record } from '../proto/confidence/flags/wasm/v1/api';
import type { MaterializationStore } from '../host/resolver';

export interface KvStoreOptions {
  kv: KVNamespace;
  /** The request's `ctx.waitUntil`: writes run after the response. */
  waitUntil(promise: Promise<unknown>): void;
  /** Expiry of written assignments. Unset: they never expire. */
  ttlSeconds?: number;
  /** Receives failed writes. */
  reportFailure(error: unknown): void;
}

/**
 * A MaterializationStore on KV. Create one per request: writes are scheduled on that request's
 * `waitUntil`. A failed read rejects, so the Resolver resolves without materializations instead of
 * treating the unit as unassigned (which would overwrite its assignment).
 */
export class KvMaterializationStore implements MaterializationStore {
  constructor(private readonly options: KvStoreOptions) {}

  async read(requested: Materialization_Record[]): Promise<Materialization_Record[]> {
    const { kv } = this.options;
    const found = await Promise.all(
      requested.map(async ({ unit, materialization, rule }) => {
        if (rule === '') {
          // Membership: is the unit in the materialization under any rule?
          const { keys } = await kv.list({ prefix: kvPrefix(unit, materialization), limit: 1 });
          return keys.length > 0 ? { unit, materialization, rule: '', variant: '' } : undefined;
        }
        const variant = await kv.get(kvKey(unit, materialization, rule));
        return variant === null ? undefined : { unit, materialization, rule, variant };
      }),
    );
    return found.filter(r => r !== undefined);
  }

  write(assignments: Materialization_Record[]): void {
    const { kv, ttlSeconds, waitUntil, reportFailure } = this.options;
    const options = ttlSeconds === undefined ? undefined : { expirationTtl: ttlSeconds };
    const puts = assignments
      .filter(r => r.rule !== '')
      .map(r => kv.put(kvKey(r.unit, r.materialization, r.rule), r.variant, options));
    if (puts.length === 0) return;
    waitUntil(
      Promise.allSettled(puts).then(results => {
        const failed = results.filter(r => r.status === 'rejected');
        if (failed.length > 0) {
          reportFailure(
            new AggregateError(
              failed.map(r => r.reason),
              `${failed.length} of ${puts.length} materialization writes failed`,
            ),
          );
        }
      }),
    );
  }
}

export function encodeComponent(s: string): string {
  return s.replaceAll('%', '%25').replaceAll(':', '%3A');
}

export function kvKey(unit: string, materialization: string, rule: string): string {
  return `${kvPrefix(unit, materialization)}${encodeComponent(rule)}`;
}

export function kvPrefix(unit: string, materialization: string): string {
  return `mat:${encodeComponent(unit)}:${encodeComponent(materialization)}:`;
}
