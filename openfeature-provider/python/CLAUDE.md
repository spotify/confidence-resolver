# Python OpenFeature Provider

## Overview

PyPI package: `confidence-openfeature-provider`

OpenFeature provider that resolves flags locally in a state-to-wasm **flag module**: a WebAssembly
module compiled per client credential from that client's flags, fetched encrypted from the
Confidence CDN and run on wasmtime (`wasmtime` PyPI package, Cranelift only).

## Architecture

- **`src/confidence/`**: public API: `ConfidenceProvider`, `ProviderConfig`, `ExposureMode`,
  the materialization store API (`materialization.py`) and the hosted store
  (`remote_materialization_store.py`), and value mapping (`value.py`).
- **`_internal/host`**: runs a module on wasmtime: ABI validation, one `Store` and instance behind
  a `threading.Lock`, resolve/evaluate/apply/flush calls, host imports (`write_logs`,
  `current_time`, `random_seed`), and the dedupe filters, linked wasm to wasm.
- **`_internal/cdn`**: fetches and decrypts the credential's module (AES-GCM), with ETags.
- **`_internal/ingest`**: ships flag logs to `ingestion.confidence.dev/v1/flagLogs:write`, with the
  module's log token as Bearer.
- **`_internal/engine`**: module generations: polls the CDN, swaps in a new module without dropping
  evaluations, flushes logs on a timer and on swap and shutdown, rebuilds after a trap.
- **`proto/`**: generated from `../proto` (`make proto`, committed); don't edit.

Test modules come from `../testdata/modules` (see its README); `tests/testutil/backend.py` is a fake
CDN and ingestion on `httpx.MockTransport`. Event tracking (`track()`) isn't supported yet; it will
come through the module.

## Build & Test

```bash
make build
make test       # unit tests
make test-e2e   # needs CONFIDENCE_CLIENT_SECRET and CONFIDENCE_CLIENT_ENCRYPTION_KEY
make lint
make proto      # regenerate src/confidence/proto
```

E2E tests are the `tests/*e2e_test.py` files: `make test` skips them, `make test-e2e` runs only
them, against the production CDN and ingestion. Use Python 3.11-3.13 for the venv: `grpcio-tools`
(dev only, for `make proto`) has no wheels for newer interpreters.

## Why the single-threaded (ST) module

Go and Java run the `OPENFEATURE_MT_1` module, which imports shared memory and lets an instance pool
run in parallel. Python runs `OPENFEATURE_ST_1`: the module defines its own memory, so no shared
memory support is needed, which released wasmtime-py doesn't have. Under the GIL a pool doesn't help
(measured 2-3x slower than one locked instance), and with one instance ST and MT are equally fast.
Revisit MT when wasmtime-py supports shared memory and free-threaded CPython has a fast protobuf. The
switch is local to `_internal/host` and the profile constant in `_internal/engine`.

## Gotchas

- **ST memory moves when it grows.** Never cache the memory base address across calls; the resolver
  re-reads it whenever `data_len` changes.
- **A module call always runs to completion.** Host imports (`write_logs`, `current_time`,
  `random_seed`) catch every exception, because one escaping into wasm becomes a trap that poisons
  the instance. A trap poisons the generation: it is never flushed (its logs are lost) and the engine
  rebuilds it from the same module bytes with fresh dedupe filters.
- **Suspended resolves have exactly one owner.** Every path that doesn't resume one calls
  `resolve_process_discard` exactly once.
- **Dedupe filter memory is per Store.** The ST filter uses an ordinary wasm memory, which belongs to
  one Store, and a new Store per generation is what frees the old module's memory (one long-lived
  Store would leak every retired module). On a swap its bytes are copied into the new generation's
  filters, under the old generation's lock. Go and Java avoid the copy with the threaded filter's
  shared memory, which needs wasmtime-py `SharedMemory` support: broken in released versions
  (wasmtime-py#318, open, no fix merged or released). Moving to the MT profile once that ships removes the copy.
- **The dedupe filter asset** `_internal/host/assets/dedupe-filter.wasm` is a byte-identical copy of
  state-to-wasm's `dedupe-filter/dedupe-filter.wasm` (single-threaded; last changed in state-to-wasm
  `d15c0dd`). Keep it in sync with the module's `apply_filter`/`schema_filter` imports.
- A typo'd host resolves, so default hosts are constants and the overrides are private
  `ProviderConfig` fields used only by tests. Never log the client secret, encryption key, log token
  or module bytes (the module embeds the secret).
- **Poisoned generations are drained, not abandoned.** Go abandons them because a reader may be stuck
  on a lock the aborted call holds. Here the lock is released when a call fails, so the engine waits
  for in-flight evaluations and then drops the Store without calling into it.
- **Generated protos register `confidence.flags.*` in protobuf's default descriptor pool.** Another
  package that registers the same file names fails at import with a duplicate-file-name `TypeError`
  (the Go provider panics the same way). The only one known is the superseded 0.15 of this same
  distribution, which pip never co-installs with 0.16.
