// A fake module CDN, profile registration and flag-log ingestion, served through a `fetch`
// function: the JS counterpart of Go's internal/testutil.Backend.

import { readFileSync } from 'node:fs';
import { ClientModule } from '../proto/confidence/flags/wasm/v1/client_module';
import { WriteFlagLogsRequest } from '../proto/confidence/flags/wasm/v1/api';

export const KEY = '00'.repeat(31) + '01';
export const SECRET = 'test-secret';
export const CDN_URL = 'https://cdn.test';
export const REGISTRATION_URL = 'https://register.test/v1/profile:register';
export const INGEST_URL = 'https://ingest.test/v1/flagLogs:write';

const testdata = new URL('../../../testdata/modules/', import.meta.url);

/** A module from openfeature-provider/testdata/modules, e.g. `basic-st`. */
export function testModule(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`${name}.wasm`, testdata)));
}

export async function seal(module: Uint8Array, logToken: string, hex = KEY): Promise<Uint8Array<ArrayBuffer>> {
  const key = await crypto.subtle.importKey(
    'raw',
    Uint8Array.from(hex.match(/../g)!, b => parseInt(b, 16)),
    'AES-GCM',
    false,
    ['encrypt'],
  );
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, ClientModule.encode({ module, logToken }).finish()),
  );
  return new Uint8Array([...iv, ...ct]);
}

export interface Ingested {
  token: string;
  request: WriteFlagLogsRequest;
}

export class Backend {
  /** What the CDN serves; a status instead of a module answers with that status. */
  private artifact: { body: Uint8Array<ArrayBuffer>; etag: string } | number = 404;
  private version = 0;
  readonly ingested: Ingested[] = [];
  cdnRequests = 0;
  conditionalHits = 0;
  registrations = 0;
  /** Status ingestion answers with. */
  ingestStatus = 200;
  /** Awaited before the CDN answers, to hold a fetch in flight. */
  cdnGate: Promise<void> | undefined;
  /** Awaited before ingestion answers, to hold a delivery in flight. */
  ingestGate: Promise<void> | undefined;

  /** Serves a test module (by name) or raw wasm, with a fresh ETag. */
  async publish(module: string | Uint8Array, logToken = 'log-token'): Promise<void> {
    const wasm = typeof module === 'string' ? testModule(module) : module;
    this.artifact = { body: await seal(wasm, logToken), etag: `"v${++this.version}"` };
  }

  /** Makes the CDN answer with `status` until the next publish. */
  fail(status: number): void {
    this.artifact = status;
  }

  /** Flag-assigned entries across every ingested batch. */
  assigned(): number {
    return this.ingested.reduce((n, i) => n + (i.request.flagAssigned?.length ?? 0), 0);
  }

  readonly fetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (new URL(url).origin === CDN_URL) {
      this.cdnRequests++;
      await this.cdnGate;
      const artifact = this.artifact;
      if (typeof artifact === 'number') return new Response(null, { status: artifact });
      if (headers.get('If-None-Match') === artifact.etag) {
        this.conditionalHits++;
        return new Response(null, { status: 304 });
      }
      return new Response(artifact.body, { status: 200, headers: { ETag: artifact.etag } });
    }
    if (url === REGISTRATION_URL) {
      this.registrations++;
      return new Response('{}', { status: 200 });
    }
    if (url === INGEST_URL) {
      const body = new Uint8Array(init!.body as Uint8Array);
      await this.ingestGate;
      if (this.ingestStatus === 200) {
        this.ingested.push({
          token: headers.get('Authorization')!.replace(/^Bearer /, ''),
          request: WriteFlagLogsRequest.decode(body),
        });
      }
      return new Response(null, { status: this.ingestStatus });
    }
    throw new Error(`unexpected request to ${url}`);
  }) as typeof fetch;

  /** Engine options pointing at this backend. */
  options() {
    return {
      clientSecret: SECRET,
      encryptionKey: KEY,
      cdnUrl: CDN_URL,
      registrationUrl: REGISTRATION_URL,
      ingestUrl: INGEST_URL,
      fetch: this.fetch,
    };
  }
}
