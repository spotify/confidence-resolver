import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { dedupeFilterWasm } from './dedupe-filter';

it('embeds dedupe-filter.wasm verbatim', () => {
  const file = new Uint8Array(readFileSync(new URL('./dedupe-filter.wasm', import.meta.url)));
  expect(dedupeFilterWasm()).toEqual(file);
});
