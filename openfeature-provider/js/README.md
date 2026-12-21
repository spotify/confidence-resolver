# Confidence OpenFeature Local Provider for JavaScript

> [!NOTE]
> This is the `next` version of the provider, built on compiled flag modules and released as
> release candidates under the `next` npm tag. For the current release, see the provider on `main`.
> Upgrading from 0.25 or earlier? See [Upgrading from 0.25](#upgrading-from-025).

OpenFeature provider for [Confidence](https://confidence.spotify.com/) feature flags that evaluates
flags locally for minimal latency.

## Features

- **Local resolution**: evaluates flags in a WebAssembly module compiled from your client's flags,
  fetched from the Confidence CDN. No remote resolve call per evaluation (flags that use the
  [remote materialization store](#remote-store) read it over the network).
- **Automatic sync**: picks up a new flag module as flags change.
- **Exposure logging** and resolve analytics, batched to the Confidence backend.
- **Event tracking**: `track()` stores custom events in the flag module; they are delivered with its
  flag logs, with no separate event queue or sender. Events tracked before the provider's first
  flag module loads (startup tracking) are dropped — the module is where events are stored — and
  the provider logs one warning when it happens.
- **[React integration](./README-REACT.md)** for Next.js App Router and Pages Router.

## Requirements

- Node.js 20+, or another runtime with `fetch`, Web Crypto (`crypto.subtle`) and WebAssembly
  (Bun, Deno).
- Server-side use only: the flag module contains all your client's flag rules.

## Installation

Release candidates are published under the `next` tag:

```bash
yarn add @spotify-confidence/openfeature-server-provider-local@next @openfeature/server-sdk

# Optional: enable logs
yarn add debug
```

## Getting Your Credentials

You'll need a **client secret** from Confidence.

**📖 See the [Integration Guide: Getting Your Credentials](../INTEGRATION_GUIDE.md#getting-your-credentials)**
for step-by-step instructions.

## Encryption

The provider fetches its flag module encrypted and decrypts it before loading it, so the encryption
key for your client credential is required. Each credential has a unique key, available alongside it
in [Confidence Admin](https://app.confidence.spotify.com/admin/clients). It must be exactly 64
hexadecimal characters; a missing or malformed key fails at construction, before any network
activity, and the provider never falls back to plaintext. See the
[Integration Guide](../INTEGRATION_GUIDE.md#encryption) for background.

## Quick Start

The first startup with a new client credential may take longer while its flag module is built.

```ts
import { OpenFeature } from '@openfeature/server-sdk';
import { createConfidenceServerProvider } from '@spotify-confidence/openfeature-server-provider-local';

const provider = createConfidenceServerProvider({
  flagClientSecret: process.env.CONFIDENCE_FLAG_CLIENT_SECRET!,
  encryptionKey: process.env.CONFIDENCE_CLIENT_ENCRYPTION_KEY!,
});

await OpenFeature.setProviderAndWait(provider);

const client = OpenFeature.getClient();
const context = { targetingKey: 'user-123', country: 'US' };

const enabled = await client.getBooleanValue('test-flag.enabled', false, context);

// On shutdown: flushes buffered flag logs.
await OpenFeature.close();
```

Flag keys are `<flag>.<path>`: the part before the first dot is the flag, the rest selects a field
of its value. A key without a path evaluates the whole flag (use `getObjectValue`).

## Options

| Option | Default | Description |
|---|---|---|
| `flagClientSecret` | required | The client secret |
| `encryptionKey` | required | The credential's encryption key, 64 hexadecimal characters |
| `initializeTimeout` | 60 000 | Milliseconds `initialize` waits for the first flag module |
| `statePollInterval` | 10 000 | Milliseconds between checks for a new flag module; at least 1 000 |
| `exposureMode` | `'DEDUPLICATED'` | `'DEDUPLICATED'`, `'ALL'` or `'NONE'`; see [Exposure](#exposure) |
| `materializationStore` | none | Your [store](#materialization-stores), or `'remote'` for the one Confidence hosts |
| `fetch` | `globalThis.fetch` | Used for every request to Confidence |

Flag logs are flushed every 30 seconds, and when a buffer fills. The flush interval is fixed.

## Error Handling

Evaluations never throw: on failure they return your default value with an OpenFeature error code
(`PROVIDER_NOT_READY` before the first module is loaded, `PROVIDER_FATAL`, `FLAG_NOT_FOUND`,
`TYPE_MISMATCH`, `GENERAL`).

```ts
const details = await client.getBooleanDetails('my-flag.enabled', false, context);
if (details.errorCode) console.error(details.errorCode, details.errorMessage);
```

**📖 See the [Integration Guide: Error Handling](../INTEGRATION_GUIDE.md#error-handling)** for
common failure scenarios.

### Initialization at startup

`initialize()` waits up to `initializeTimeout` for the first flag module.

- **Timeout** (the CDN is unreachable, or the credential's module is still building): throws with
  `PROVIDER_NOT_READY` and the status is `ERROR`. The provider keeps checking in the background,
  serves your defaults meanwhile, and emits `PROVIDER_READY` once the module is installed.
- **Rejected** (HTTP 4xx other than 404/408/429, a module that fails to decrypt or validate): throws
  with `PROVIDER_FATAL` and the status is `FATAL`. Fix the configuration and create a new provider.

`setProviderAndWait` rethrows these, so the choice of failing fast or serving defaults is yours:

```ts
try {
  await OpenFeature.setProviderAndWait(provider);
} catch (e) {
  console.warn('Confidence provider init failed; serving flag defaults', e);
}
```

Once a module is installed, any refresh failure keeps the last working module.

## Serverless

The provider flushes flag logs and checks for new modules on timers. On serverless platforms
(Vercel, AWS Lambda, Netlify Functions) a function may be frozen between requests, so the timers
don't run then: flag logs are delayed, and lost if the instance is shut down. Call
`await OpenFeature.close()` where you can, for example in a shutdown hook.

## Exposure

By default an exposure is logged for each evaluation, deduplicated: repeated identical exposures for
the same unit and variant within a short window are logged once. `exposureMode: 'ALL'` logs every
evaluation and `'NONE'` none (only for exceptional cases: experiment results and exposure counts
depend on exposures).

To skip exposure for a single evaluation, set `_confidence_skip_apply: true` in the evaluation
context; it is never sent to the module.

### Resolve now, apply later

`provider.resolve(context, flagNames)` resolves flags without logging exposure and returns a
bundle with a resolve token. Log the exposure later, when the value is actually used, with
`provider.applyFlag(resolveToken, flagName)`. The [React integration](./README-REACT.md) is built on
this.

## Materialization Stores

Flags with sticky assignments or materialized segments need a store:

1. **Sticky assignments** keep units in their variant even when targeting attributes change, so an
   experiment's intake can be paused.
2. **Materialized segments** are precomputed sets of units to target.

Without a store, such flags resolve with a `GENERAL` error and return your default.

### Remote store

The store Confidence hosts, with no infrastructure of your own. Each evaluation of such a flag then
makes a network call (reads time out after 2 s, writes after 5 s).

```ts
const provider = createConfidenceServerProvider({
  flagClientSecret: process.env.CONFIDENCE_FLAG_CLIENT_SECRET!,
  encryptionKey: process.env.CONFIDENCE_CLIENT_ENCRYPTION_KEY!,
  materializationStore: 'remote',
});
```

### Your own store

For lower latency, implement `MaterializationStore` on your own storage (Redis, DynamoDB, ...):

```ts
import type { MaterializationStore } from '@spotify-confidence/openfeature-server-provider-local';

class MyRedisStore implements MaterializationStore {
  async readMaterializations(readOps: MaterializationStore.ReadOp[]): Promise<MaterializationStore.ReadResult[]> {
    // `variant` ops: the unit's stored variant for the rule, if any.
    // `inclusion` ops: whether the unit is in the materialized segment.
    // Omit a result to mean "no assignment" or "not included".
  }

  async writeMaterializations(writeOps: MaterializationStore.WriteOp[]): Promise<void> {
    // Persist the variant assignments.
  }
}
```

Writes don't delay the evaluation; a failed write is logged. If a read fails, it is logged and the
flags that needed it return your default; nothing is written. For read-only stores, omit
`writeMaterializations`.

## Metrics

`provider.getPrometheusMetrics()` returns the flag module's metrics in the Prometheus text format,
or an empty string before the first module is loaded. *Experimental.*

## Logging

Logging uses the [`debug`](https://www.npmjs.com/package/debug) library if it is installed;
otherwise logging is a no-op. Namespaces start with `cnfd`, and levels are hierarchical
(`cnfd:*:warn` also enables `error`):

```bash
DEBUG=cnfd:* node app.js
```

## Testing

Inject `fetch` to stub the network. Call `await provider.onClose()` to flush flag logs
deterministically.

## Upgrading from 0.25

This version runs a flag module compiled for your client instead of the bundled resolver. Code
using the OpenFeature API keeps working; these options and exports changed:

| 0.25 | Now |
|---|---|
| `stateUpdateInterval` (default 30 s) | `statePollInterval` (default 10 s) |
| `flushInterval` | Removed: flushing is fixed at 30 s |
| `enableApplyDedup: false` | `exposureMode: 'ALL'` |
| `disableExposureCollection: true` | `exposureMode: 'NONE'` |
| `materializationStore: 'CONFIDENCE_REMOTE_STORE'` | `materializationStore: 'remote'` |
| `./node` and `./fetch` entry points | Removed: import from the package root everywhere |
| `wasmPath`, `wasmUrl` | Removed: there is no resolver wasm in the package |
| `track()` | Supported: events go through the flag module's `track` export and ship with its flag logs |
| `ProviderOptionsExt` (type) | `ProviderOptions` |
| `provider.updateState()` | Removed, with no public replacement: the provider polls every `statePollInterval` |
| `provider.flush()` | Removed, with no public replacement: flag logs flush every 30 s; `onClose()` flushes and shuts the provider down |
| Node.js 18+ | Node.js 20+ |

Also:

- The first startup with a new client credential may take longer while its flag module is built.
- Evaluations return OpenFeature's standard reasons: `TARGETING_MATCH` (was `MATCH`), `DEFAULT`
  (was `NO_SEGMENT_MATCH`), `DISABLED` (was `FLAG_ARCHIVED`). Bundles from `resolve()`, used by the
  React integration, keep the old reasons.
- Evaluation, including type checks, runs in the flag module, as in the other providers. A
  fractional number default (`0.5`) for an integer field is now a `TYPE_MISMATCH`; use an integral
  default (`0`), which matches integer and double fields.
- `applyFlag` no longer throws: a failure (the provider isn't ready, a malformed token) is logged.
- The bundle is much smaller: about 120 kB (24 kB gzipped) instead of about 700 kB.

## License

See the root `LICENSE` file.
