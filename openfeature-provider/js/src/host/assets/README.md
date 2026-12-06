# Assets

- `dedupe-filter.wasm`: the single-threaded dedupe filter, verbatim from state-to-wasm
  `dedupe-filter/dedupe-filter.wasm` at `d15c0dd3`, the same commit as the threaded filter the Go and
  Java providers ship. It imports ordinary (unshared) `env.memory`; the host sizes that memory (see
  `host/filter.ts`).

To update, copy the file from a newer state-to-wasm commit and record the commit here.
