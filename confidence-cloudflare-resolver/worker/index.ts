// Worker entry point. The deployer bundles the credential's single-threaded flag module as
// `build/module.wasm` (Workers can't compile wasm at runtime) next to the dedupe filter.
//
// Per isolate: the filters, the Resolver (one module instance), the ingest sink and the flusher,
// built on the first request. Per request: the materialization store and the request context.

import flagModule from '../build/module.wasm';
import filterModule from './assets/dedupe-filter.wasm';
import { createApp, type Handler } from './app/app';
import { importTokenKey } from './app/token';
import { APPLY_FILTER_PAGES, dedupeFilter, SCHEMA_FILTER_PAGES } from './host/filter';
import { Resolver } from './host/resolver';
import { LogFlusher } from './logs/flusher';
import { IngestSink } from './logs/ingest';
import { KvMaterializationStore } from './materialization/kv-store';

export interface Env {
  /** (secret) The module's log token, for ingestion. */
  CONFIDENCE_LOG_TOKEN: string;
  /** (secret) AES-128 key for resolve tokens, base64. */
  RESOLVE_TOKEN_ENCRYPTION_KEY: string;
  /** Sticky assignments; without it, flags that need them resolve as not supported. */
  CONFIDENCE_MATERIALIZATIONS_KV?: KVNamespace;
  MATERIALIZATION_TTL_SECONDS?: string;
  /** Default true. "false" honours the SDK's `apply` (deferred apply through flags:apply). */
  FORCE_APPLY?: string;
  ALLOWED_ORIGIN?: string;
  /** The deployed module's ETag and the deployer version, for /v1/state:etag. */
  RESOLVER_STATE_ETAG?: string;
  DEPLOYER_VERSION?: string;
  /** Overrides the ingestion endpoint, for local runs and tests. */
  CONFIDENCE_INGEST_URL?: string;
  LOG_FLUSH_CHECK_MS?: string;
  LOG_FLUSH_MAX_AGE_MS?: string;
}

const reportFailure = (error: unknown) => console.error('confidence resolver:', error);

let app: Promise<Handler> | undefined;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    app ??= build(env);
    let handler: Handler;
    try {
      handler = await app;
    } catch (error) {
      app = undefined; // retry on the next request
      reportFailure(error);
      return new Response('resolver is misconfigured', { status: 500 });
    }
    return handler(request, ctx);
  },
} satisfies ExportedHandler<Env>;

export async function build(env: Env): Promise<Handler> {
  if (!env.CONFIDENCE_LOG_TOKEN) throw new Error('CONFIDENCE_LOG_TOKEN is not configured');
  if (!env.RESOLVE_TOKEN_ENCRYPTION_KEY) throw new Error('RESOLVE_TOKEN_ENCRYPTION_KEY is not configured');
  const tokenKey = await importTokenKey(env.RESOLVE_TOKEN_ENCRYPTION_KEY);
  const sink = new IngestSink({ logToken: env.CONFIDENCE_LOG_TOKEN, reportFailure, url: env.CONFIDENCE_INGEST_URL });
  const resolver = new Resolver({
    module: flagModule,
    applyFilter: dedupeFilter(filterModule, APPLY_FILTER_PAGES),
    schemaFilter: dedupeFilter(filterModule, SCHEMA_FILTER_PAGES),
    writeLogs: batch => sink.send(batch),
    reportFailure,
    onPoison: error => console.error('confidence resolver: module trapped; recreating it', error),
    // Workers freeze the clock during synchronous work; yielding once lets it catch up, so the
    // latency the module reports is real.
    settleClock: () => scheduler.wait(0),
  });
  const flusher = new LogFlusher({
    flush: waitUntil => resolver.flushLogs({ waitUntil }),
    reportFailure,
    checkAfterMs: positiveInt(env.LOG_FLUSH_CHECK_MS),
    maxAgeMs: positiveInt(env.LOG_FLUSH_MAX_AGE_MS),
  });
  const kv = env.CONFIDENCE_MATERIALIZATIONS_KV;
  const ttlSeconds = positiveInt(env.MATERIALIZATION_TTL_SECONDS);
  return createApp({
    resolver,
    flusher,
    tokenKey,
    forceApply: env.FORCE_APPLY?.trim().toLowerCase() !== 'false',
    allowedOrigin: env.ALLOWED_ORIGIN ?? '*',
    etag: env.RESOLVER_STATE_ETAG ?? '',
    version: env.DEPLOYER_VERSION ?? '',
    store: ctx =>
      kv ? new KvMaterializationStore({ kv, ttlSeconds, reportFailure, waitUntil: p => ctx.waitUntil(p) }) : undefined,
    reportFailure,
  });
}

function positiveInt(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`expected a positive integer, got "${value}"`);
  return n;
}
