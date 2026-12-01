// Checks a flag module's function signatures against the host's tables. The Worker can only check
// names and kinds (it has a compiled module, not bytes); the deployer has the bytes, so it reads
// the type, import, function and export sections and compares every signature the host relies on.

import {
  IMPORT_SIGNATURES,
  InvalidModuleError,
  OPTIONAL_EXPORT_SIGNATURES,
  REQUIRED_EXPORT_SIGNATURES,
  type Signature,
  validateModule,
} from '../worker/host/module';

const VALUE_TYPES: Record<number, string> = { 0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64', 0x7b: 'v128' };

interface Parsed {
  imports: Map<string, string>; // `module.name` → signature, function imports only
  exports: Map<string, string>; // name → signature, function exports only
}

/** Throws InvalidModuleError listing every mismatch. Runs the Worker's own checks first. */
export function checkModule(bytes: Uint8Array): void {
  // workers-types declares Module abstract (Workers can't compile); Node can.
  validateModule(new (WebAssembly.Module as unknown as new (b: Uint8Array) => WebAssembly.Module)(bytes));
  const { imports, exports } = parse(bytes);
  const problems: string[] = [];
  for (const [key, actual] of imports) {
    const expected = IMPORT_SIGNATURES.get(key);
    if (expected && actual !== show(expected)) problems.push(`import ${key} is ${actual}, expected ${show(expected)}`);
  }
  for (const [table, required] of [
    [REQUIRED_EXPORT_SIGNATURES, true],
    [OPTIONAL_EXPORT_SIGNATURES, false],
  ] as const) {
    for (const [name, expected] of table) {
      const actual = exports.get(name);
      if (actual === undefined) {
        if (required) problems.push(`missing function export ${name}`);
      } else if (actual !== show(expected)) {
        problems.push(`export ${name} is ${actual}, expected ${show(expected)}`);
      }
    }
  }
  if (problems.length > 0) throw new InvalidModuleError(problems);
}

function show(s: Signature): string {
  return `(${s.params.join(', ')}) -> (${s.results.join(', ')})`;
}

function parse(bytes: Uint8Array): Parsed {
  const r = new Reader(bytes);
  if (r.u32le() !== 0x6d736100 || r.u32le() !== 1) throw new InvalidModuleError(['not a wasm module']);
  const types: string[] = [];
  const funcTypes: number[] = []; // function index space → type index
  const imports = new Map<string, string>();
  const exportIndices = new Map<string, number>();
  while (!r.done()) {
    const id = r.byte();
    const end = r.leb() + r.pos;
    if (id === 1) {
      for (let n = r.leb(); n > 0; n--) {
        if (r.byte() !== 0x60) throw new InvalidModuleError(['unsupported type form']);
        const params = r.vec(() => r.valueType());
        const results = r.vec(() => r.valueType());
        types.push(`(${params.join(', ')}) -> (${results.join(', ')})`);
      }
    } else if (id === 2) {
      for (let n = r.leb(); n > 0; n--) {
        const key = `${r.name()}.${r.name()}`;
        const kind = r.byte();
        if (kind === 0) {
          const type = r.leb();
          funcTypes.push(type);
          imports.set(key, types[type] ?? '?');
        } else if (kind === 1) {
          r.byte();
          r.limits();
        } else if (kind === 2) {
          r.limits();
        } else if (kind === 3) {
          r.byte();
          r.byte();
        } else {
          throw new InvalidModuleError([`unsupported import kind ${kind}`]);
        }
      }
    } else if (id === 3) {
      for (let n = r.leb(); n > 0; n--) funcTypes.push(r.leb());
    } else if (id === 7) {
      for (let n = r.leb(); n > 0; n--) {
        const name = r.name();
        const kind = r.byte();
        const index = r.leb();
        if (kind === 0) exportIndices.set(name, index);
      }
    }
    r.pos = end;
  }
  const exports = new Map<string, string>();
  for (const [name, index] of exportIndices) exports.set(name, types[funcTypes[index] ?? -1] ?? '?');
  return { imports, exports };
}

class Reader {
  pos = 0;
  constructor(private readonly b: Uint8Array) {}

  done(): boolean {
    return this.pos >= this.b.length;
  }

  byte(): number {
    if (this.pos >= this.b.length) throw new InvalidModuleError(['truncated module']);
    return this.b[this.pos++]!;
  }

  u32le(): number {
    return (this.byte() | (this.byte() << 8) | (this.byte() << 16) | (this.byte() << 24)) >>> 0;
  }

  leb(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = this.byte();
      result += (b & 0x7f) * 2 ** shift;
      if ((b & 0x80) === 0) return result;
      shift += 7;
    }
  }

  vec<T>(item: () => T): T[] {
    const out: T[] = [];
    for (let n = this.leb(); n > 0; n--) out.push(item());
    return out;
  }

  valueType(): string {
    const t = this.byte();
    return VALUE_TYPES[t] ?? `0x${t.toString(16)}`;
  }

  name(): string {
    const len = this.leb();
    const s = new TextDecoder().decode(this.b.subarray(this.pos, this.pos + len));
    this.pos += len;
    return s;
  }

  limits(): void {
    const flags = this.byte();
    this.leb();
    if (flags & 1) this.leb();
  }
}
