// Dedupe filters answer the module's `apply_filter.seen` and `schema_filter.seen` imports.

/** `seen(fingerprint)`: 1 if the fingerprint was already present, else 0 (and it is now). */
export type Filter = (fingerprint: bigint) => number;

/** Every exposure is logged. */
export const NEVER_SEEN: Filter = () => 0;

/** No exposure is logged. */
export const ALWAYS_SEEN: Filter = () => 1;

/** Default sizes, as in the threaded hosts: 8 pages hold ~61k fingerprints. */
export const APPLY_FILTER_PAGES = 8;
export const SCHEMA_FILTER_PAGES = 2;

/**
 * A dedupe filter on the single-threaded `dedupe-filter.wasm`, with its own fixed-size memory. It is
 * independent of any module instance, so its history survives a module instance being recreated.
 */
export function dedupeFilter(filterModule: WebAssembly.Module, pages: number): Filter {
  if (!Number.isInteger(pages) || pages < 1) throw new Error(`filter pages must be a positive integer, got ${pages}`);
  const memory = new WebAssembly.Memory({ initial: pages, maximum: pages });
  const { seen } = new WebAssembly.Instance(filterModule, { env: { memory } }).exports;
  if (typeof seen !== 'function') throw new Error('filter module does not export seen');
  return seen as Filter;
}
