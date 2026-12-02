import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  IMPORT_SIGNATURES,
  InvalidModuleError,
  REQUIRED_EXPORT_SIGNATURES,
  type Signature,
} from '../worker/host/module';
import { checkModule } from './signatures';

const testdata = new URL('../../openfeature-provider/testdata/modules/', import.meta.url);

/** Assembles a module exporting memory and the given functions (bodies: unreachable). */
function assemble(imports: Map<string, Signature>, exports: Map<string, Signature>): Uint8Array {
  const leb = (n: number) => {
    const out: number[] = [];
    do {
      let b = n & 0x7f;
      n >>>= 7;
      if (n) b |= 0x80;
      out.push(b);
    } while (n);
    return out;
  };
  const name = (s: string) => [...leb(s.length), ...new TextEncoder().encode(s)];
  const vt = (t: string) => (t === 'i32' ? 0x7f : 0x7e);
  const type = (s: Signature) => [
    0x60,
    ...leb(s.params.length),
    ...s.params.map(vt),
    ...leb(s.results.length),
    ...s.results.map(vt),
  ];
  const section = (id: number, items: number[][]) => {
    const body = [...leb(items.length), ...items.flat()];
    return [id, ...leb(body.length), ...body];
  };
  const sigs = [...imports.values(), ...exports.values()];
  const imported = [...imports.keys()].map((key, i) => {
    const [mod, field] = key.split('.') as [string, string];
    return [...name(mod), ...name(field), 0, ...leb(i)];
  });
  const defined = [...exports.keys()].map((_, i) => leb(imports.size + i));
  const exported = [
    [...name('memory'), 2, 0],
    ...[...exports.keys()].map((n, i) => [...name(n), 0, ...leb(imports.size + i)]),
  ];
  const bodies = [...exports.keys()].map(() => [3, 0, 0x00, 0x0b]);
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    1,
    0,
    0,
    0,
    ...section(1, sigs.map(type)),
    ...section(2, imported),
    ...section(3, defined),
    ...section(5, [[0, 1]]),
    ...section(7, exported),
    ...section(10, bodies),
  ]);
}

const problems = (bytes: Uint8Array) => {
  try {
    checkModule(bytes);
    return [];
  } catch (error) {
    if (error instanceof InvalidModuleError) return error.problems;
    throw error;
  }
};

describe('checkModule', () => {
  it('accepts the single-threaded fixture modules', () => {
    for (const name of ['basic-st.wasm', 'intake-st.wasm']) {
      expect(problems(readFileSync(new URL(name, testdata)))).toEqual([]);
    }
  });

  it('accepts a module matching the tables exactly', () => {
    expect(problems(assemble(new Map(IMPORT_SIGNATURES), new Map(REQUIRED_EXPORT_SIGNATURES)))).toEqual([]);
  });

  it('rejects an export with the wrong signature', () => {
    const exports = new Map(REQUIRED_EXPORT_SIGNATURES);
    exports.set('apply_flags', { params: ['i32'], results: ['i32'] });
    expect(problems(assemble(new Map(IMPORT_SIGNATURES), exports))).toEqual([
      'export apply_flags is (i32) -> (i32), expected (i64) -> (i32)',
    ]);
  });

  it('rejects an import with the wrong signature', () => {
    const imports = new Map(IMPORT_SIGNATURES);
    imports.set('env.current_time', { params: [], results: ['i32'] });
    expect(problems(assemble(imports, new Map(REQUIRED_EXPORT_SIGNATURES)))).toEqual([
      'import env.current_time is () -> (i32), expected () -> (i64)',
    ]);
  });

  it('rejects an optional export with the wrong signature', () => {
    const exports = new Map(REQUIRED_EXPORT_SIGNATURES);
    exports.set('unpack_bitsets', { params: ['i32'], results: [] });
    expect(problems(assemble(new Map(), exports))).toEqual(['export unpack_bitsets is (i32) -> (), expected () -> ()']);
  });

  it('runs the Worker checks too', () => {
    const exports = new Map(REQUIRED_EXPORT_SIGNATURES);
    exports.delete('flush_logs');
    expect(problems(assemble(new Map(), exports))).toEqual(['missing function export flush_logs']);
  });

  it('rejects the threaded variant', () => {
    expect(problems(readFileSync(new URL('basic.wasm', testdata)))[0]).toMatch(/threaded variant/);
  });
});
