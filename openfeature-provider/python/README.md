# Confidence OpenFeature Provider for Python

> [!NOTE]
> This is the `next` version of the provider, built on compiled flag modules and released as
> release candidates. For the current release, see the provider on `main`.

![Status: Experimental](https://img.shields.io/badge/status-experimental-orange)

An OpenFeature provider for [Confidence](https://confidence.spotify.com/) feature flags that evaluates flags locally for minimal latency.

## Features

- **Local Resolution**: Evaluates flags locally in a WebAssembly module compiled from your
  client's flags, fetched from the Confidence CDN and run with [wasmtime](https://pypi.org/project/wasmtime/)
- **Low Latency**: No network calls during flag evaluation
- **Automatic Sync**: Picks up new flag modules as flags change
- **Exposure Logging**: Exposure logging and resolve analytics
- **Event Tracking**: `track()` stores custom events in the flag module; they are delivered with
  its flag logs, with no separate event queue or sender. Events tracked before the provider's
  first flag module loads (startup tracking) are dropped — the module is where events are stored
  — and the provider logs one warning when it happens.
- **OpenFeature Compatible**: Works with the standard OpenFeature Python SDK, including async evaluation

## Installation

Release candidates need `--pre` (or a pinned version):

```bash
pip install --pre confidence-openfeature-provider
```

## Requirements

- Python 3.10+
- OpenFeature SDK 0.10.0+

## Getting Your Credentials

You'll need a **client secret** from Confidence.

**📖 See the [Integration Guide: Getting Your Credentials](../INTEGRATION_GUIDE.md#getting-your-credentials)**
for step-by-step instructions.

## Encryption

The provider fetches its flag module encrypted and decrypts it before loading it, so the encryption
key for your client credential is required. Each credential has a unique key, available alongside it
in [Confidence Admin](https://app.confidence.spotify.com/admin/clients). It must be exactly 64
hexadecimal characters; a missing or malformed key fails before any network activity, and the
provider never falls back to plaintext. See the
[Integration Guide](../INTEGRATION_GUIDE.md#encryption) for background.

## Quick Start

The first startup with a new client credential may take longer while its flag module is built.

```python
import logging

from openfeature import api
from openfeature.evaluation_context import EvaluationContext

from confidence import ConfidenceProvider

provider = ConfidenceProvider(
    client_secret="your-client-secret",
    encryption_key="your-encryption-key",  # 64 hexadecimal characters
)
try:
    api.set_provider_and_wait(provider)  # waits for the first flag module; see below
except Exception:
    logging.exception("Confidence provider init failed; serving flag defaults")

client = api.get_client()
ctx = EvaluationContext(targeting_key="user-123", attributes={"country": "US"})
enabled = client.get_boolean_value("test-flag.enabled", False, ctx)
```

Flag keys are `<flag>.<path>`: the part before the first dot is the flag, the rest selects a
field of its value. A key without a path evaluates the whole flag (use `get_object_value`).

The constructor validates its arguments and raises `ValueError` for an empty `client_secret`, a
malformed `encryption_key`, or both a store and the remote store. It does no network I/O.

## Configuration

Pass a `ProviderConfig` as `config=`. Durations are in seconds.

| Field | Default | Description |
|---|---|---|
| `materialization_store` | `None` | Your [store](#materialization-stores) for sticky assignments and materialized segments |
| `use_remote_materialization_store` | `False` | Use Confidence's hosted store instead. Mutually exclusive with `materialization_store` |
| `max_memory_bytes` | 64 MiB | Cap on the flag module's memory |
| `state_poll_interval` | 10.0 | How often to check for a new flag module |
| `initialization_timeout` | 60.0 | How long `initialize()` waits for the first module |
| `exposure_mode` | `ExposureMode.DEDUPLICATED` | `DEDUPLICATED`, `ALL` or `NONE` |
| `http_client` | provider-owned | An `httpx.Client` used for every request to Confidence |
| `logger` | `logging.getLogger("confidence")` | Logger for provider messages |

```python
from confidence import ConfidenceProvider, ExposureMode, ProviderConfig

provider = ConfidenceProvider(
    "your-client-secret",
    "your-encryption-key",
    ProviderConfig(initialization_timeout=90.0, exposure_mode=ExposureMode.ALL),
)
```

## Error Handling

Evaluations never raise: on failure they return your default value with an OpenFeature error
code (`PROVIDER_NOT_READY` before the first module is loaded, `PROVIDER_FATAL` after shutdown,
`FLAG_NOT_FOUND`, `TYPE_MISMATCH`, `INVALID_CONTEXT`, `GENERAL`). A default of the wrong type for the
evaluation method is a `TYPE_MISMATCH`.

### Initialization at startup

`initialize()` waits up to `initialization_timeout` for the first flag module; register with
`set_provider_and_wait`, so failures surface at the call site instead of as a `PROVIDER_ERROR`
event.

- **Timeout** (the CDN is unreachable, or the credential's module is still building): raises
  `GeneralError`. The provider keeps retrying in the background, serves your defaults meanwhile,
  and emits `PROVIDER_READY` once the module is installed.
- **Credential rejected** (other HTTP 4xx, a module that fails to decrypt or validate): raises
  `ProviderFatalError`. Fix the configuration and register a new provider.

`set_provider_and_wait` rethrows both, so the choice of failing fast or serving defaults is
yours: let the error propagate to fail fast, or catch it to keep booting on defaults.

```python
try:
    api.set_provider_and_wait(provider)
except Exception:
    logger.exception("Confidence provider init failed; serving flag defaults")
```

In async startup code (an ASGI lifespan, for example), keep the wait off the event loop:

```python
await asyncio.to_thread(api.set_provider_and_wait, provider)
```

Plain `set_provider(provider)` never blocks — on OpenFeature SDK 0.10.0+ it initializes on a
background thread — but failures surface only as a `PROVIDER_ERROR` event, and evaluations serve
defaults until `PROVIDER_READY` fires.

Once a module is installed, any refresh failure keeps the last working module.

## Exposure

By default an exposure is logged for each evaluation, deduplicated. `ExposureMode.ALL` logs every
evaluation and `ExposureMode.NONE` none. To skip exposure for a single evaluation, set the context
attribute `_confidence_skip_apply` to `True`; it is never sent to the module.

## Materialization Stores

Flags with sticky assignments or materialized segments need a store. Without one, such flags
resolve with a `GENERAL` error and return your default (segments that Confidence can answer from
the module itself still work).

Implement `MaterializationStore` (it must be thread-safe) or use the hosted store:

```python
ProviderConfig(use_remote_materialization_store=True)
```

```python
from confidence import (
    ReadOpInclusion, ReadResultInclusion, ReadOpVariant, ReadResultVariant, WriteOpVariant,
)

class MyStore:
    def read(self, ops):  # list[ReadOpVariant | ReadOpInclusion] -> list[ReadResult]
        ...

    def write(self, ops):  # list[WriteOpVariant] -> None
        ...
```

A `ReadResultVariant` with `variant=None` (or empty) means no assignment. Writes are
fire-and-forget on a background thread: a slow or failing store never delays an evaluation.
Raise `MaterializationNotSupportedError` from a method you don't support.

## Async

`resolve_*_details_async` run the evaluation on a worker thread with `asyncio.to_thread`. Cancelling
the awaiter doesn't stop the thread: a module call always runs to completion.

## Shutdown

`provider.shutdown()` (or `api.shutdown()`) is idempotent. It stops background work, flushes
pending logs to Confidence (waiting up to 10 seconds), drains pending store writes (5 seconds)
and releases the flag module. Always shut down before the process exits, or buffered logs are lost.

## Differences from the Go and Java providers

- **Single-threaded flag module.** This provider runs the `OPENFEATURE_ST_1` module profile; Go
  and Java run the multi-threaded one. wasmtime-py doesn't support shared memory yet.
- **One module instance, behind a lock.** There is no `instances` option. Calls into the module
  are serialized, which is as fast as a pool under the GIL.
- **No interpreter option.** wasmtime-py always compiles to native code.
- **Dedupe history is copied, not shared.** Go and Java keep one dedupe filter for the provider's
  lifetime, in a wasm shared memory that every module generation links to. wasmtime-py can't do that
  yet: its `SharedMemory` support is broken in released versions
  ([wasmtime-py#318](https://github.com/bytecodealliance/wasmtime-py/issues/318), still open, with no
  fix merged or released), which is also why this
  provider runs the single-threaded module. Its filter uses an ordinary memory, which belongs to one
  wasmtime Store, and each generation needs its own Store so the old module's memory is freed. So
  Python copies the filter into the new generation on a swap. Entries written while the old
  generation drains are lost, and a generation rebuilt after a trap starts empty, so a few duplicate
  exposures can occur around those events.
- **Redirects are never followed** on any request to Confidence, including the module download.
- **Defaults are type-checked in Python terms.** Integers must fit in 64 bits, a `None` default for a
  typed flag is a `TYPE_MISMATCH`, and an object default must be a `dict` (a list is a
  `TYPE_MISMATCH`). For a `dict` default the module also checks the fields of a schema inferred from
  it, but only booleans, strings and nested dicts: numbers are left out, because Python code mixes
  `0` and `0.0` while the module distinguishes integer and double fields. A bool or string key that
  the flag doesn't have is therefore a `TYPE_MISMATCH` (as with a Go struct), while a partial dict
  is fine. Values that can't be described (`None`, lists) are left out too; a default with nothing
  describable is evaluated without a schema.
- **Store writes can be dropped.** They run on one background thread. If the store falls so far
  behind that 1024 batches are waiting, further writes are dropped, which means **sticky assignments
  in them are lost** and those units may get a different variant later. Go and Java never drop
  writes; they let memory grow instead. A dropped write is counted in
  `ConfidenceProvider.dropped_writes` and logged once per burst. Keep your store fast or watch the
  counter. The hosted store's timeouts (2 s reads, 5 s writes) aren't configurable.
- No direct `resolve()` / `apply_flags()` and no Prometheus metrics yet.

## License

See the root `LICENSE` file.
