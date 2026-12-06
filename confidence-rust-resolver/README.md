# Confidence Rust resolver

Resolves Confidence flags locally from the credential's compiled flag module (state-to-wasm,
threaded `OPENFEATURE_MT_1` profile), run on [wasmtime](https://wasmtime.dev).

| Crate | What |
|-------|------|
| `core/` (`confidence-resolver-core`) | The library: module host, CDN fetcher, flag-log shipper, and the engine that swaps module generations |
| `cli/` (`confidence-resolver`) | The binary: `serve` (a local resolver service, e.g. a sidecar) and `resolve` (one-off resolves) |

The OpenFeature provider (`openfeature-provider/rust`) builds on `core`.

## `confidence-resolver serve`

```bash
export CONFIDENCE_CLIENT_SECRET='…'
export CONFIDENCE_CLIENT_ENCRYPTION_KEY='…'
confidence-resolver serve --listen 127.0.0.1:8080 --listen unix:/run/confidence/resolver.sock
```

| Option | Default | |
|--------|---------|-|
| `--listen` | `127.0.0.1:8080` | `host:port` or `unix:/path`; repeat for several |
| `--resolve-token-key` / `CONFIDENCE_RESOLVE_TOKEN_KEY` | none | Base64 AES-128 key. With it, resolve tokens are sealed (AES-GCM) so clients can't read or alter them; without it they pass through as the module produced them. Replicas behind one load balancer need the same key. |
| `--exposure` | `deduplicated` | `deduplicated`, `all` or `none` |
| `--init-timeout` | `60s` | Wait for the first module; the server keeps polling after it |
| `--shutdown-timeout` | `10s` | On SIGTERM: drain requests, then flush logs |

Log level: `RUST_LOG` (default `info`).

### API

The online resolver's, so callers that proxy it switch by changing the URL.

| Method | Path | |
|--------|------|-|
| POST | `/v1/flags:resolve` | `ResolveFlagsRequest` → `ResolveFlagsResponse` |
| POST | `/v1/flags:apply` | `ApplyFlagsRequest` with a resolve token from this resolver |
| POST | `/v1/telemetry:upload` | Accepted and ignored |
| GET | `/metrics` | The module's telemetry, Prometheus text |
| GET | `/healthz`, `/readyz` | Liveness; readiness (a module is installed) |

Bodies are protobuf with `Content-Type: application/x-protobuf` (what the SDKs send), otherwise
proto3 JSON; responses use the request's format. The request's `apply` is honoured. Flags that need
a materialization store resolve with `RESOLVE_REASON_MATERIALIZATION_NOT_SUPPORTED` (no store yet).

### Behind nginx

Keep upstream connections alive: without it, nginx opens a connection per request.

```nginx
upstream confidence {
    server unix:/run/confidence/resolver.sock;
    keepalive 32;
}

server {
    location /v1/flags: {
        proxy_pass http://confidence;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
    }
}
```

## `confidence-resolver resolve`

```bash
confidence-resolver resolve --flag my-flag --context '{"targeting_key": "user-1"}'
```

Prints the `ResolveFlagsResponse` as JSON. `--apply` records exposures.

## Development

```bash
cargo test                # everything; tests use ../openfeature-provider/testdata
cargo run --release -p confidence-resolver-core --example bench -- 8   # rough throughput
```

Never send flag logs from local experiments to production ingestion: point `CONFIDENCE_INGEST_URL`
at a local server.
