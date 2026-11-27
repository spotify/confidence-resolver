// Validates a flag module's imports and exports before it is instantiated.
//
// The JS API exposes names and kinds, not function signatures, and a Worker has only the compiled
// module, not its bytes. Signatures are therefore not checked here; the deployer, which has the
// bytes, is the place for that.

const IMPORTS = new Map<string, WebAssembly.ImportExportKind>([
  ['env.write_logs', 'function'],
  ['env.current_time', 'function'],
  ['env.random_seed', 'function'],
  ['apply_filter.seen', 'function'],
  ['schema_filter.seen', 'function'],
]);

const REQUIRED_EXPORTS = [
  'alloc',
  'free',
  'resolve_process_start',
  'resolve_process_resume',
  'resolve_process_discard',
  'apply_flags',
  'flush_logs',
  'ack_logs',
] as const;

const OPTIONAL_EXPORTS = [
  'allocated_bytes',
  'metrics_snapshot',
  'observe_client_resolve_latency',
  'unpack_bitsets',
  'evaluate',
] as const;

export type RequiredExport = (typeof REQUIRED_EXPORTS)[number];
export type OptionalExport = (typeof OPTIONAL_EXPORTS)[number];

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
    } else if (IMPORTS.get(key) !== kind) {
      problems.push(IMPORTS.has(key) ? `import ${key} is a ${kind}` : `unknown import ${key} (${kind})`);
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
