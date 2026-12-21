# Confidence Cloudflare Resolver

> [!NOTE]
> **`next` branch:** rewritten on state-to-wasm modules and not released yet. The released
> resolver and deployer are on `main`. Upgrading from them: see
> [Migrating from the previous deployer](#migrating-from-the-previous-deployer).

A Cloudflare Worker that resolves Confidence flags at Cloudflare's edge, and a Docker image that
deploys it to your account. The Worker runs your credential's flags compiled to a WebAssembly
module, the same module the Confidence server providers run, so a resolve never leaves
Cloudflare. Call it from your own Workers through a
[service binding](#calling-the-resolver), or over HTTP.

## Prerequisites

- Docker.
- A Confidence **backend** client secret and its encryption key (shown next to the secret when you
  create it).
- A Cloudflare API token with:
  - **Account > Workers Scripts > Edit**
  - **Account > Workers KV Storage > Edit**, only with `ENABLE_STICKY_ASSIGNMENTS`

  The deployer checks these on the account before changing anything and names what's missing. A
  token for another account fails the same check: compare the account id in the error.

## Usage

```bash
docker run --rm \
    -e CLOUDFLARE_API_TOKEN='your-cloudflare-api-token' \
    -e CONFIDENCE_CLIENT_SECRET='your-confidence-client-secret' \
    -e CONFIDENCE_CLIENT_ENCRYPTION_KEY='your-confidence-client-encryption-key' \
    ghcr.io/spotify/confidence-cloudflare-deployer:confidence-cloudflare-resolver-v<version>
```

Images are tagged with their release tag, e.g. `confidence-cloudflare-resolver-v0.20.0-rc1`.
Release candidates from `next` are never tagged `latest`, which still points to the previous
deployer's last release.

Each run:

1. **Fetches the credential's flag module** from the Confidence module CDN and decrypts it. A
   credential's very first run registers it for the module and waits for it to be published, up to
   5 minutes.
2. **Skips the deploy** when the Worker already serves this module with the same deployer version
   and deployment config (`Done: unchanged`).
3. **Deploys** the Worker as `confidence-cloudflare-resolver` (or `<prefix>-confidence-cloudflare-resolver`).
   The module's log token and the resolve-token encryption key are uploaded as Worker secrets,
   never as plaintext variables.
4. **Verifies** the deploy: polls `GET /v1/state:etag` on the Worker's workers.dev URL until the
   new version answers for the new module. That call loads the module and unpacks it completely,
   so an answer proves the module runs and fits in the isolate's memory.
5. **Rolls back** to the previous version if verification fails within 2 minutes, and exits
   nonzero.

> [!IMPORTANT]
> The deployer doesn't poll. Run it on a schedule (a cron job or a scheduled CI job) to pick up
> flag changes; runs with nothing new exit after a few requests.

Exit status: 0 for `deployed`, `unchanged` or `built`; 1 on any error.

## Options

| Variable | Description |
|----------|-------------|
| `CLOUDFLARE_ACCOUNT_ID` | Required when the Cloudflare API token has access to more than one account |
| `WORKER_NAME_PREFIX` | Deploys as `<prefix>-confidence-cloudflare-resolver`, with KV namespace `<prefix>-resolver-materializations` |
| `CONFIDENCE_RESOLVER_ALLOWED_ORIGIN` | CORS allowed origin; default `*` |
| `ENABLE_STICKY_ASSIGNMENTS` | Any value: create (or reuse) a KV namespace for [sticky assignments](#sticky-assignments) and bind it |
| `MATERIALIZATION_TTL_SECONDS` | Expiry of sticky assignments in KV; default none |
| `FORCE_APPLY` | Default `true`: every resolve is applied. `false` honours the SDK's `apply` ([deferred apply](#deferred-apply)) |
| `RESOLVE_TOKEN_ENCRYPTION_KEY` | AES-128 key, base64, for resolve tokens. Generated on the first deploy if unset, and kept as a Worker secret |
| `WORKERS_DEV` | Default `true`: the Worker keeps its workers.dev URL, which the deployer skips and verifies through, also when you add routes. `false` turns the URL off; every run then deploys, unverified |
| `FORCE_DEPLOY` | Any value: deploy even when the module is unchanged |
| `NO_DEPLOY` | Any value: write `build/deploy.wrangler.toml` and `build/module.wasm` without deploying. Without `CLOUDFLARE_API_TOKEN` it makes no Cloudflare API calls |
| `WRANGLER_CONFIG_APPEND_FILE` | TOML appended to the generated wrangler config; see [below](#extending-the-wrangler-configuration) |
| `WRANGLER_DEPLOY_TAG`, `WRANGLER_DEPLOY_MESSAGE` | Passed to `wrangler deploy --tag` and `--message` |
| `WRANGLER_DEPLOY_ARGS` | More `wrangler deploy` arguments, one per line |
| `WRANGLER_DEPLOY_ARGS_FILE` | A file of `wrangler deploy` arguments, one per line |
| `CONFIDENCE_MODULE_CDN_URL` | Overrides the module CDN |

### What triggers a redeploy

In addition to a new module or deployer version, the deployer detects changes to the client secret,
allowed origin, force-apply setting, sticky assignments (including the resolved KV namespace ID),
materialization TTL, explicitly supplied resolve-token key, `WORKERS_DEV`, appended Wrangler config,
and Wrangler deploy arguments, including arguments read from a file.

Tags and messages (`WRANGLER_DEPLOY_TAG` and `WRANGLER_DEPLOY_MESSAGE`) count as arguments. Use stable
values if you want unchanged runs to skip: a timestamp or CI run ID changes the config every run.

The deployer expects to manage the Worker. Changes made directly in the Cloudflare dashboard aren't
compared with the deployer config and may be overwritten on the next deploy. Set `FORCE_DEPLOY=1` to
reapply the deployer config without waiting for another change.

### Extending the wrangler configuration

Use `WRANGLER_CONFIG_APPEND_FILE` for settings the deployer doesn't manage, such as routes,
observability destinations or tail consumers:

```toml
# wrangler-extra.toml
[[tail_consumers]]
service = "my-tail-worker"

[observability.logs]
enabled = true
destinations = ["otel-gateway-logs"]
```

```bash
docker run --rm \
    -v "$PWD/wrangler-extra.toml:/config/wrangler-extra.toml:ro" \
    -e WRANGLER_CONFIG_APPEND_FILE=/config/wrangler-extra.toml \
    -e CLOUDFLARE_API_TOKEN=... -e CONFIDENCE_CLIENT_SECRET=... -e CONFIDENCE_CLIENT_ENCRYPTION_KEY=... \
    ghcr.io/spotify/confidence-cloudflare-deployer:confidence-cloudflare-resolver-v<version>
```

The file is appended after the generated `[vars]`, so its first non-comment line must be a table
header such as `[[routes]]` or `[observability.logs]`. Adding routes keeps the workers.dev URL on
(see `WORKERS_DEV`).

## Calling the resolver

**Service binding (recommended):** a [service binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/)
lets your Worker call the resolver inside Cloudflare's network, without a trip over the internet.

```json
{
  "name": "my-worker",
  "main": "src/index.ts",
  "compatibility_date": "2025-02-04",
  "services": [{ "binding": "CONFIDENCE", "service": "confidence-cloudflare-resolver" }]
}
```

With `WORKER_NAME_PREFIX` the service name is `<prefix>-confidence-cloudflare-resolver` instead.

With [`@spotify-confidence/sdk`](https://www.npmjs.com/package/@spotify-confidence/sdk), use
`ConfidenceClient`. Unlike the older `Confidence` class it is stateless: nothing to reuse or close,
one per request is fine, `resolve` never rejects (a failure yields an errored bundle that
[evaluates to defaults](https://github.com/spotify/confidence-sdk-js/blob/main/packages/sdk/README.md)),
and deadlines and deferred apply are plain options.

In your own Worker's `fetch` handler (a Pages Function looks the same), create the client per
request and resolve through the binding:

```typescript
import { ConfidenceClient } from '@spotify-confidence/sdk';

interface Env {
  CONFIDENCE_CLIENT_SECRET: string;
  CONFIDENCE: Fetcher;
}

export default {
  async fetch(request, env): Promise<Response> {
    const client = new ConfidenceClient({
      flagClientSecret: env.CONFIDENCE_CLIENT_SECRET,
      // Bindings route by binding, not by hostname, so any absolute URL works here.
      baseUrl: 'https://confidence-cloudflare-resolver.example.workers.dev',
      // Wrap the binding fetch in an arrow: passing the method itself detaches it from the
      // binding, and Workers rejects the call with "Illegal invocation".
      fetch: (...args) => env.CONFIDENCE.fetch(...args),
    });
    const bundle = await client.resolve([], { targeting_key: 'user-123' }, {
      apply: false, // deferred apply: the exposure counts when the value is shown
      signal: AbortSignal.timeout(1000),
    });
    return Response.json(bundle);
  },
} satisfies ExportedHandler<Env>;
```

- `resolve([], …)` resolves every flag available to the secret in one call; the bundle is plain
  JSON, so it can be forwarded to a browser, which evaluates it with `FlagBundle.evaluate` and
  records exposures later with `client.apply(bundle.resolveToken, ['my-flag'])` (see
  [deferred apply](#deferred-apply)). Fire-and-forget applies go through `ctx.waitUntil`; the
  client keeps no background work of its own.
- With the deployer's default `FORCE_APPLY=true` every resolve is applied regardless of the
  request's `apply`.

Your Worker needs `CONFIDENCE_CLIENT_SECRET` because the resolver validates the credential on
every request and answers `401 UNAUTHENTICATED` for an unknown one: the secret is what selects the
flag module to resolve against. Keep it as a Worker secret and resolve server-side; it must never
reach the browser.

**OpenFeature:** the resolver also works behind the official OpenFeature provider,
[`@spotify-confidence/openfeature-server-provider`](https://www.npmjs.com/package/@spotify-confidence/openfeature-server-provider):
`createConfidenceServerProvider({ clientSecret, resolveBaseUrl, applyBaseUrl, fetchImplementation, timeout })`,
with both URLs pointing at the Worker and `fetchImplementation` set to the service-binding fetch
from above. Two things to know in a Worker: the provider wraps the deprecated `Confidence` class
and fires applies in the background right after each resolve, which a Worker silently drops unless
`waitUntil: p => ctx.waitUntil(p)` is threaded into `Confidence.create` and the built instance is
passed to the `createConfidenceServerProvider(confidence)` overload; and each flag evaluation
costs one resolve plus one apply, while every resolve requests the whole bundle (`flags: []`), so
N evaluated flags mean 2N binding calls. OpenFeature providers built on the stateless
`ConfidenceClient` will fit Workers better: one bundle resolve per evaluation context (cache the
in-flight promise, not the result, so concurrent evaluations share one resolve) plus one batched
apply wired to `waitUntil`. Until those ship, a thin custom Provider in that shape avoids both
issues. The reference Pages example app compares both shapes: `functions/api/of-flags.ts`
(official provider) and `functions/api/of-client-flags.ts` (custom bridge).

Note that each call through a binding counts as a Worker request on your Cloudflare plan.

**HTTP:** the Worker also answers on its workers.dev URL and any routes you add, for callers
outside Cloudflare.

### API

| Method | Path | |
|--------|------|-|
| POST | `/v1/flags:resolve` | `ResolveFlagsRequest` → `ResolveFlagsResponse`, proto3 JSON |
| POST | `/v1/flags:apply` | `ApplyFlagsRequest` with a resolve token from this Worker |
| POST | `/v1/events:track` | `TrackRequest`; the module stores the events and delivers them with its flag logs |
| POST | `/v1/telemetry:upload` | Accepted and ignored |
| GET | `/v1/state:etag` | `{ etag, version, memoryBytes }` of the deployed module |
| OPTIONS | `*` | CORS preflight |

Bodies and responses are proto3 JSON. A minimal resolve round trip:

```bash
curl -X POST 'https://confidence-cloudflare-resolver.example.workers.dev/v1/flags:resolve' \
    -H 'Content-Type: application/json' \
    -d '{
      "flags": ["flags/my-flag"],
      "evaluationContext": { "targeting_key": "user-123" },
      "clientSecret": "<backend client secret>",
      "apply": false
    }'
```

```json
{
  "resolvedFlags": [
    {
      "flag": "flags/my-flag",
      "variant": "flags/my-flag/variants/control",
      "value": { "message": "control" },
      "reason": "RESOLVE_REASON_MATCH",
      "shouldApply": false,
      "assignmentOrigin": "flags/my-flag/rules/zphggscnfdpvcp4jy5ui"
    }
  ],
  "resolveToken": "SGFsbG8gd29ybGQ=",
  "resolveId": "0b9e6c1a-4f2e-4b8a-9c3d-1e2f3a4b5c6d"
}
```

- Flag ids carry a `flags/` prefix (`my-flag` resolves as `flags/my-flag`), and variants are
  `flags/<name>/variants/<variant>`. An empty `flags` array resolves every flag available to the
  secret.
- Flag names must not contain dots: SDK evaluation splits a flag key at the first dot into flag
  name and property path (`my-flag.title` evaluates the path `title` of the flag `my-flag`), so a
  flag named `my.flag` is looked up as `my` and fails with `FLAG_NOT_FOUND`. Flag ids from the
  Confidence console are dot-free; keep mock and raw-HTTP flag names dot-free too, so the resolved
  flags evaluate correctly in any SDK.
- `reason` is a `ResolveReason` name (`RESOLVE_REASON_MATCH`, `RESOLVE_REASON_NO_SEGMENT_MATCH`,
  `RESOLVE_REASON_MATERIALIZATION_NOT_SUPPORTED`, …); the full list is in
  [`types.proto`](../openfeature-provider/proto/confidence/flags/resolver/v1/types.proto).
- `resolveToken` is base64. `/v1/flags:apply` takes it back with the flags to record and answers
  `{}`:

```bash
curl -X POST 'https://confidence-cloudflare-resolver.example.workers.dev/v1/flags:apply' \
    -H 'Content-Type: application/json' \
    -d '{
      "flags": [{ "flag": "flags/my-flag", "applyTime": "2026-12-02T10:15:00Z" }],
      "clientSecret": "<backend client secret>",
      "resolveToken": "<base64 token from the resolve>",
      "sendTime": "2026-12-02T10:15:00Z"
    }'
```

- `"apply": false` defers the exposure (see [deferred apply](#deferred-apply)); `"apply": true`
  (what SDKs send by default) records it in the same call. Note the deployer's default
  `FORCE_APPLY=true` applies every resolve regardless of the request.

## Developing against the resolver locally

Use this when you're building or debugging a caller and want the real resolver next to it: to try
binding wiring, credentials or deferred apply without deploying, or to reproduce a resolve
question against your own credential. Run the resolver under `wrangler dev` next to your app's own
`wrangler dev` or `wrangler pages dev`; a service binding in local dev connects across dev
sessions by name, so the binding you declare for production points at the locally running resolver
with no config changes.

1. **Build the Worker without deploying.** Run the deployer image in `NO_DEPLOY` mode: it fetches
   your credential's module from the CDN and writes the Worker's generated config and module to
   the image's `build/`. Mounting a directory over it puts the files on your host, and without
   `CLOUDFLARE_API_TOKEN` the run makes no Cloudflare API calls:

   ```bash
   docker run --rm \
       -v "$PWD/build:/src/confidence-cloudflare-resolver/build" \
       -e NO_DEPLOY=1 \
       -e CONFIDENCE_CLIENT_SECRET='…' \
       -e CONFIDENCE_CLIENT_ENCRYPTION_KEY='…' \
       ghcr.io/spotify/confidence-cloudflare-deployer:confidence-cloudflare-resolver-v<version>
   ```

2. **Run the generated config.** The config points `main` at `../worker/index.ts`, one directory
   above the build output, so run it from a checkout of this repository at the tag matching the
   deployer image (the [e2e tests](#building-and-testing) run exactly this from the repo root):

   ```bash
   # in a checkout of spotify/confidence-resolver, inside confidence-cloudflare-resolver/
   yarn wrangler dev --config build/deploy.wrangler.toml --env-file build/local.env
   ```

   `wrangler dev` needs the two Worker secrets the deployer would otherwise upload (Node 22, yarn
   4 through corepack):

   ```bash
   # build/local.env
   # Any AES-128 key, base64 (openssl rand -base64 16):
   RESOLVE_TOKEN_ENCRYPTION_KEY=…
   # The module's real log token is a Worker secret the deployer never prints. A placeholder
   # works: resolves succeed, only flag-log delivery fails.
   CONFIDENCE_LOG_TOKEN=placeholder
   # Keep those failed deliveries from reaching production ingestion at all:
   CONFIDENCE_INGEST_URL=http://127.0.0.1:9/v1/flagLogs:write
   ```

   With `ENABLE_STICKY_ASSIGNMENTS` in the build, the KV binding gets a placeholder id that local
   KV accepts, so sticky assignments work locally; seed one with `yarn wrangler kv key put
   'mat:{unit}:{materialization}:{rule}' <variant> --binding CONFIDENCE_MATERIALIZATIONS_KV
   --local --config build/deploy.wrangler.toml`.

3. **Run your caller.** Start your app's `wrangler dev` or `wrangler pages dev`: its service
   binding connects to the locally running resolver by name, using
   `<prefix>-confidence-cloudflare-resolver` when you deploy with `WORKER_NAME_PREFIX`. Without a
   locally running resolver, binding calls fail locally; callers over HTTP instead of a binding
   point at `http://127.0.0.1:8787` (`wrangler dev`'s default port).

## Sticky assignments

With `ENABLE_STICKY_ASSIGNMENTS`, the deployer binds a [KV namespace](https://developers.cloudflare.com/kv/)
named `resolver-materializations` (prefixed with `WORKER_NAME_PREFIX`), creating it on the first
run. Each assignment is a key `mat:{unit}:{materialization}:{rule}` holding the variant.
Assignments are written after the response, and KV is eventually consistent: a unit resolved in two
places within about a minute can be assigned twice before the first write is visible.

Without it, flags that need sticky assignments resolve with reason
`RESOLVE_REASON_MATERIALIZATION_NOT_SUPPORTED`; other flags resolve normally. Note that
`@spotify-confidence/sdk` 0.3.26 predates that reason and reports it as `UNSPECIFIED` in
`FlagBundle`: a flag that only fails for lack of materializations looks like any other miss until
the SDK learns the value.

## Deferred apply

With `FORCE_APPLY=false`, a resolve with `apply: false` returns an encrypted resolve token instead
of logging the exposure; the client sends it to `/v1/flags:apply` when the value is shown. The
token key comes from `RESOLVE_TOKEN_ENCRYPTION_KEY` if set; otherwise the Worker's existing secret
is kept, or a new key is generated on the first deploy. Changing the key invalidates tokens
issued with the old one.

## Flag logs

The Worker ships flag logs (exposures and resolve telemetry) straight to Confidence, with the
module's log token: after a quiet period (15 s after the last request), at least every minute under
steady traffic, and whenever the module's buffer fills. Delivery is retried on transient errors.
Logs held in an isolate when Cloudflare evicts it are lost, as Workers have no shutdown hook.

## Migrating from the previous deployer

- **Set `CONFIDENCE_CLIENT_ENCRYPTION_KEY`.** It is new and required: the flag module is encrypted
  with it.
- **Same Worker, same sticky assignments.** The Worker name and the sticky-assignment KV namespace
  and key format are unchanged, so the first run upgrades the existing Worker in place and keeps
  its assignments and its resolve-token key.
- **No more queues or metrics KV.** Flag logs go straight to Confidence; there is no
  `/metrics` endpoint or `/v1/events:publish`. Before the first deploy, detach the queue consumers
  the previous Worker still has on `events-queue`, `flag-logs-queue` and each `flag-logs-queue-<n>`
  shard (`npx wrangler queues consumer remove <queue> <worker>` per queue, or Queues in the
  dashboard). They outlive the old config, and while one is attached Cloudflare rejects the new
  Worker's deploy with `Queue handler is missing [code: 11001]` because the new Worker has no
  `queue()` handler. Detaching doesn't touch resolves, so the cutover stays zero-downtime, but
  flag logs and events still sitting in the queues are lost. If losing those is a problem for
  you, reach out to the team or open an issue. The deployer lists the queues
  (`flag-logs-queue*`, `events-queue`) and `resolver-metrics` namespace it finds but never deletes
  them: delete them once the new Worker is running.
- **Retired settings,** ignored with a warning: `ENABLE_METRICS`, `ENABLE_APPLY_DEDUP`,
  `FLAG_LOG_SINK`, `FLAG_LOGS_QUEUE_COUNT`, `FLAG_LOGS_CONSUMER_CONCURRENCY`,
  `SKIP_PREFLIGHT_TEST`, `CONFIDENCE_RESOLVER_STATE_URL`.
- **The token** no longer needs **Workers Queues > Edit**.
- **Verification replaces the preflight.** The old local memory preflight is gone; the deploy is
  checked on Cloudflare itself and rolled back if it fails.

## Building and testing

From the repository root:

```bash
docker build --target confidence-cloudflare-resolver.deployer -t confidence-cloudflare-deployer .
```

In this directory (Node 22, yarn 4 through corepack):

```bash
make build      # bundle the deployer into build/deployer.mjs
make test       # unit tests
make lint       # typecheck and formatting
make test-e2e   # needs CONFIDENCE_CLIENT_SECRET and CONFIDENCE_CLIENT_ENCRYPTION_KEY
```

The e2e tests run the deployer's offline build (`NO_DEPLOY` without a token) and then the Worker it
builds under `wrangler dev`, against the real module CDN and ingestion.
