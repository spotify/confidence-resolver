// Validates a flag module's imports and exports before it is instantiated.
//
// The JS API exposes names and kinds, not function signatures, and a Worker has only the compiled
// module, not its bytes. Signatures are therefore not checked here: the deployer, which has the
// bytes, checks them against the tables below (deploy/signatures.ts).

/** A function signature: parameter and result value types. */
export interface Signature {
  readonly params: readonly ValueType[];
  readonly results: readonly ValueType[];
}
export type ValueType = 'i32' | 'i64';

const sig = (params: ValueType[], results: ValueType[] = []): Signature => ({ params, results });

/** Imports a module may declare (it need not use all of them), as `module.name`. */
export const IMPORT_SIGNATURES: ReadonlyMap<string, Signature> = new Map([
  ['env.write_logs', sig(['i64'])],
  ['env.current_time', sig([], ['i64'])],
  ['env.random_seed', sig([], ['i64'])],
  ['apply_filter.seen', sig(['i64'], ['i32'])],
  ['schema_filter.seen', sig(['i64'], ['i32'])],
]);

const REQUIRED = {
  alloc: sig(['i32'], ['i32']),
  free: sig(['i32']),
  resolve_process_start: sig(['i64'], ['i64']),
  resolve_process_resume: sig(['i32', 'i64'], ['i64']),
  resolve_process_discard: sig(['i32']),
  apply_flags: sig(['i64'], ['i32']),
  track: sig(['i64'], ['i32']),
  flush_logs: sig([]),
  ack_logs: sig(['i64']),
};

/** Used when present; a present export with the wrong signature is rejected. */
const OPTIONAL = {
  allocated_bytes: sig([], ['i32']),
  metrics_snapshot: sig(['i32'], ['i64']),
  observe_client_resolve_latency: sig(['i32', 'i64']),
  unpack_bitsets: sig([]),
  evaluate: sig(['i64', 'i64'], ['i64']),
};

export const REQUIRED_EXPORT_SIGNATURES: ReadonlyMap<string, Signature> = new Map(Object.entries(REQUIRED));
export const OPTIONAL_EXPORT_SIGNATURES: ReadonlyMap<string, Signature> = new Map(Object.entries(OPTIONAL));

const REQUIRED_EXPORTS = Object.keys(REQUIRED) as RequiredExport[];
const OPTIONAL_EXPORTS = Object.keys(OPTIONAL) as OptionalExport[];

export type RequiredExport = keyof typeof REQUIRED;
export type OptionalExport = keyof typeof OPTIONAL;

/**
 * Throws unless `module` is a single-threaded flag module: it must define its own memory (the
 * threaded variant imports `host.memory`), import nothing unknown, and export what the host calls.
 */
export function validateModule(module: WebAssembly.Module): void {
  const problems: string[] = [];
  for (const { module: mod, name, kind } of WebAssembly.Module.imports(module)) {
    const key = `${mod}.${name}`;
    if (key === 'host.memory') {
      problems.push('imports host.memory: this is the threaded variant; Workers need the single-threaded one');
    } else if (!IMPORT_SIGNATURES.has(key) || kind !== 'function') {
      problems.push(IMPORT_SIGNATURES.has(key) ? `import ${key} is a ${kind}` : `unknown import ${key} (${kind})`);
    }
  }
  const exports = new Map(WebAssembly.Module.exports(module).map(e => [e.name, e.kind]));
  if (exports.get('memory') !== 'memory') problems.push('missing memory export');
  for (const name of REQUIRED_EXPORTS) {
    if (exports.get(name) !== 'function') problems.push(`missing function export ${name}`);
  }
  for (const name of OPTIONAL_EXPORTS) {
    const kind = exports.get(name);
    if (kind !== undefined && kind !== 'function') problems.push(`export ${name} is a ${kind}`);
  }
  if (problems.length > 0) throw new InvalidModuleError(problems);
}

export class InvalidModuleError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid flag module: ${problems.join('; ')}`);
    this.name = 'InvalidModuleError';
  }
}
