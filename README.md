# Confidence OpenFeature Providers — `next`

> [!IMPORTANT]
> This is the long-lived `next` branch, where the providers are being rebuilt. For released
> versions, use [`main`](https://github.com/spotify/confidence-resolver/tree/main).

## Goal

Move every Confidence OpenFeature provider from the in-repo Rust resolver to **compiled flag
modules**.

Today each provider embeds one generic resolver (Rust compiled to WebAssembly) and feeds it the
account's full resolver state. On `next`, the backend compiles each credential's flags into a
WebAssembly module of its own: it holds only that client's flags and segments, and resolves them
as straight-line code. Providers fetch their module from a CDN, run it in a wasm runtime, and
swap in new modules as flags change.

For providers this means:

- **One small host per language.** A provider loads modules, calls them and ships their logs. The
  resolver logic, and the state format, live in the modules.
- **Faster, leaner resolves.** Measured with the in-progress Go provider on production-shaped
  data: about 4–5× faster per evaluation than `main`, with about 10× less allocation.
- **Less state in memory.** A client holds its own flags, not the whole account's.

## How the branch works

- Providers are rewritten one at a time, each as a reviewed PR into `next`. Until its rewrite
  lands, a provider is kept as API reference: its source stays, it doesn't build, and its README
  says so.
- Rewritten providers are released as release candidates from `next`
  (e.g. `openfeature-provider/go/v0.30.0-rc1`), so they can be tried before GA.
- Nothing is merged from `main`. Provider fixes made on `main` are carried over when that provider
  is rewritten.
- When every provider is done, `next` replaces `main` and the GA releases ship from there.

## Status

| Provider | Status |
|----------|--------|
| [Go](./openfeature-provider/go/README.md) | Rewritten; released as release candidates |
| [Java](./openfeature-provider/java/README.md) | Rewritten; released as release candidates |
| [JavaScript/TypeScript](./openfeature-provider/js/README.md) | Rewritten, not yet released |
| [Python](./openfeature-provider/python/README.md) | Rewritten |
| [Ruby](./openfeature-provider/ruby/README.md) | Reference, pending rewrite |
| [Rust](./openfeature-provider/rust/README.md) | Reference, pending rewrite |
| [Cloudflare resolver](./confidence-cloudflare-resolver/README.md) | Rewritten, not yet released |

Not on `next` yet: `track()` (event tracking), which will return through the flag modules.

Migrating a service from a `main` provider to its release candidate? See
[openfeature-provider/MIGRATION.md](openfeature-provider/MIGRATION.md).

## Prewarm a client credential

The next release of `@spotify-confidence/cli` adds `prewarm`. Run it before the SDK first starts
so state-to-wasm can build the credential's module ahead of time. Log in, list credentials, then
replace `clients/abc/clientCredentials/xyz` with the credential name from the list:

```bash
confidence login
confidence clients credentials list --client '<client name or id>'
confidence clients credentials prewarm clients/abc/clientCredentials/xyz --sdk java --wait
```

- Choose SDKs with `--sdk java,go,js,python,cloudflare` or specify profiles directly with
  `--module-profile OPENFEATURE_MT_1`. Both flags accept repeated or comma-separated values.
- Omit both flags to get suggestions from the client's last seven days of resolve telemetry.
  If the selection is unclear, the CLI prompts you. With `--json` or no TTY, it prints the
  candidates and exits with code 2 instead of prompting.
- Use `--dry-run` to preview profiles without registering them. `--wait` polls the CDN until
  every selected module is published.

The CLI reads `module-profiles.json` at the SDK release tag reported in telemetry, or the latest
release (including RCs) for `--sdk`. If the tag lacks the manifest, it uses its bundled copy.
Like an SDK after a CDN 404, the CLI uses the credential secret to call `POST /v1/profile:register`
once per profile.

## Repository layout

- `openfeature-provider/<lang>/`: the providers
- `openfeature-provider/proto/`: the module protos providers share (verbatim copies; see its README)
- `confidence-cloudflare-resolver/`: the Cloudflare Worker resolver

## Development

```bash
docker build .   # build, unit test and lint every rewritten provider (CI's Build & Test)
make             # the same with local tools
```

The e2e tests (CI's E2E) need Confidence credentials, passed as Docker secrets:

```bash
docker build --target e2e \
  --secret id=confidence_client_secret,src=<file> \
  --secret id=confidence_client_encryption_key,src=<file> \
  .
```

## License

See `LICENSE` for details.
