// The worker's HTTP API, compatible with the Rust worker's: proto3 JSON bodies, CORS on every
// response.
//
//   POST /v1/flags:resolve     ResolveFlagsRequest → ResolveFlagsResponse
//   POST /v1/flags:apply       ApplyFlagsRequest → ApplyFlagsResponse
//   POST /v1/events:track      TrackRequest → {}; the module stores the events with its flag logs
//   POST /v1/telemetry:upload  accepted and ignored, as before
//   GET  /v1/state:etag        { etag, version, memoryBytes } of the deployed module, warmed
//   OPTIONS *                  CORS preflight

import type { Context, MaterializationStore, Resolver } from '../host/resolver';
import { ResolveError, TrackRejectedError } from '../host/resolver';
import type { LogFlusher } from '../logs/flusher';
import { ApplyFlagsRequest, ApplyFlagsResponse } from '../proto/confidence/flags/resolver/v1/api';
import { ResolveFlagsRequest, ResolveFlagsResponse } from '../proto/confidence/flags/resolver/v1/types';
import { ResolveProcessResponse_Error_Code, TrackRequest } from '../proto/confidence/flags/wasm/v1/api';
import { decryptToken, encryptToken, InvalidTokenError } from './token';

export interface AppConfig {
  resolver: Resolver;
  flusher: LogFlusher;
  tokenKey: CryptoKey;
  /** Treat every resolve as `apply: true` (default). False honours the SDK's `apply`. */
  forceApply: boolean;
  allowedOrigin: string;
  /** For `/v1/state:etag`. */
  etag: string;
  version: string;
  /** The materialization store for a request, or undefined for none. */
  store(ctx: Context): MaterializationStore | undefined;
  reportFailure(error: unknown): void;
}

export type Handler = (request: Request, ctx: Context) => Promise<Response>;

export function createApp(config: AppConfig): Handler {
  return async (request, ctx) => {
    const response = await route(config, request, ctx);
    if (request.method === 'POST') config.flusher.afterRequest(p => ctx.waitUntil(p));
    return withCors(response, config.allowedOrigin);
  };
}

async function route(config: AppConfig, request: Request, ctx: Context): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response('', { status: 200 });
  const { pathname } = new URL(request.url);
  if (request.method === 'GET' && pathname === '/v1/state:etag') {
    // Also the deployer's post-deploy check: the answer proves that the module behind this etag
    // instantiates and fits in memory with every bitset unpacked (once per instance; resolves
    // otherwise unpack lazily). A module that fails answers 500, and the deployer rolls back.
    try {
      config.resolver.warm();
    } catch (error) {
      return failure(config, error);
    }
    return Response.json({ etag: config.etag, version: config.version, memoryBytes: config.resolver.memoryBytes() });
  }
  if (request.method === 'POST') {
    switch (pathname) {
      case '/v1/flags:resolve':
        return resolve(config, request, ctx);
      case '/v1/flags:apply':
        return apply(config, request, ctx);
      case '/v1/events:track':
        return track(config, request, ctx);
      case '/v1/telemetry:upload':
        return new Response('', { status: 200 });
    }
  }
  return new Response('Not found', { status: 404 });
}

async function resolve(config: AppConfig, request: Request, ctx: Context): Promise<Response> {
  const parsed = await parse(request, ResolveFlagsRequest.fromJSON);
  if (parsed instanceof Response) return parsed;
  if (config.forceApply) parsed.apply = true;
  try {
    const response = await config.resolver.resolve(parsed, ctx, config.store(ctx));
    if (response.resolveToken.length > 0) {
      response.resolveToken = await encryptToken(config.tokenKey, response.resolveToken);
    }
    return Response.json(ResolveFlagsResponse.toJSON(response));
  } catch (error) {
    return failure(config, error);
  }
}

async function apply(config: AppConfig, request: Request, ctx: Context): Promise<Response> {
  const parsed = await parse(request, ApplyFlagsRequest.fromJSON);
  if (parsed instanceof Response) return parsed;
  // SDKs that resolved with apply=true send a background apply with an empty token: nothing to do.
  if (parsed.resolveToken.length > 0) {
    try {
      parsed.resolveToken = await decryptToken(config.tokenKey, parsed.resolveToken);
      config.resolver.applyFlags(parsed, ctx);
    } catch (error) {
      return failure(config, error);
    }
  }
  return Response.json(ApplyFlagsResponse.toJSON({}));
}

/**
 * Tracks events for remote SDKs, as the track-events plan's wire format: the TrackRequest goes to
 * the module's track export unchanged, and its events are delivered with the flag logs. Clients
 * need not batch — a web client can send one event per beacon.
 */
async function track(config: AppConfig, request: Request, ctx: Context): Promise<Response> {
  // fromJSON silently turns a non-array `events` into an empty one, which the module treats as a
  // successful no-op — rejecting the wrong shape here keeps that from swallowing a whole batch.
  // Inside parse's callback a null body, a non-array field and a null element all answer 400.
  const parsed = await parse(request, (json: unknown) => {
    if (json === null || typeof json !== 'object' || !Array.isArray((json as { events?: unknown }).events)) {
      throw new Error('events must be an array');
    }
    return TrackRequest.fromJSON(json);
  });
  if (parsed instanceof Response) return parsed;
  try {
    config.resolver.track(parsed, ctx);
  } catch (error) {
    return failure(config, error);
  }
  return Response.json({});
}

async function parse<T>(request: Request, fromJSON: (json: unknown) => T): Promise<T | Response> {
  try {
    return fromJSON(await request.json());
  } catch (error) {
    return new Response(`Invalid request payload: ${error instanceof Error ? error.message : String(error)}`, {
      status: 400,
    });
  }
}

function failure(config: AppConfig, error: unknown): Response {
  if (error instanceof InvalidTokenError) return new Response(error.message, { status: 400 });
  if (error instanceof ResolveError) {
    const status = error.code === ResolveProcessResponse_Error_Code.UNAUTHENTICATED ? 401 : 400;
    return new Response(error.message, { status });
  }
  if (error instanceof TrackRejectedError) {
    // 1: the request is malformed (an empty event name, a context too deep); retrying it as sent
    // cannot succeed. 6: it exceeds the module's 64 KiB request limit or one delivery. 5 is the
    // module running out of memory: retryable, but still the server's failure, not the client's.
    const status = error.status === 1 ? 400 : error.status === 6 ? 413 : 500;
    return new Response(error.message, { status });
  }
  // Anything else is internal: the caller gets an id to match against the logged error, not its text.
  const id = crypto.randomUUID().slice(0, 8);
  const message = error instanceof Error ? error.message : String(error);
  config.reportFailure(new Error(`internal error [${id}]: ${message}`, { cause: error }));
  return new Response(`internal error [${id}]`, { status: 500 });
}

function withCors(response: Response, allowedOrigin: string): Response {
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', allowedOrigin);
  headers.set('Access-Control-Allow-Methods', 'POST, GET, OPTIONS');
  headers.set('Access-Control-Allow-Headers', '*');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}
