// The Cloudflare API calls the deployer makes besides `wrangler deploy`.

const API = 'https://api.cloudflare.com/client/v4';

export class CloudflareError extends Error {
  override name = 'CloudflareError';
}

/** How a Worker binds a name: as a secret, a plaintext var, or not at all. */
export type Binding = 'secret' | 'plain' | 'absent' | 'no-worker';

export interface Cloudflare {
  accounts(): Promise<{ id: string; name: string }[]>;
  /** The account's workers.dev subdomain, or undefined if it has none. */
  subdomain(account: string): Promise<string | undefined>;
  /** True if the token may use this endpoint (HTTP 200). */
  canRead(account: string, path: string): Promise<boolean>;
  binding(account: string, worker: string, name: string): Promise<Binding>;
  findKvNamespace(account: string, title: string): Promise<string | undefined>;
  createKvNamespace(account: string, title: string): Promise<string>;
  /** Queue names, or undefined if the token can't list queues. */
  queueNames(account: string): Promise<string[] | undefined>;
}

export function cloudflareApi(token: string, doFetch: typeof fetch = fetch): Cloudflare {
  async function call(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
    const response = await doFetch(`${API}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: response.status, body };
  }
  async function ok(path: string, init?: RequestInit): Promise<any> {
    const { status, body } = await call(path, init);
    if (status < 200 || status >= 300 || body?.success === false) {
      const errors = (body?.errors ?? []).map((e: any) => `${e.code}: ${e.message}`).join('; ');
      throw new CloudflareError(`${init?.method ?? 'GET'} ${path}: HTTP ${status}${errors ? ` (${errors})` : ''}`);
    }
    return body?.result;
  }
  return {
    async accounts() {
      return ((await ok('/accounts?per_page=50')) as any[]).map(a => ({ id: a.id, name: a.name }));
    },
    async subdomain(account) {
      const { status, body } = await call(`/accounts/${account}/workers/subdomain`);
      if (status === 200 && body?.result?.subdomain) return body.result.subdomain as string;
      if (status === 404 || (status === 200 && !body?.result?.subdomain)) return undefined;
      throw new CloudflareError(`GET workers/subdomain: HTTP ${status}`);
    },
    async canRead(account, path) {
      return (await call(`/accounts/${account}${path}`)).status === 200;
    },
    async binding(account, worker, name) {
      const { status, body } = await call(`/accounts/${account}/workers/scripts/${worker}/settings`);
      if (status === 404) {
        // 10007: the script doesn't exist (as wrangler's isWorkerNotFoundError).
        if ((body?.errors ?? []).some((e: any) => e.code === 10007)) return 'no-worker';
        throw new CloudflareError(`GET ${worker}/settings: HTTP 404 without "worker not found"`);
      }
      if (status !== 200 || !Array.isArray(body?.result?.bindings)) {
        throw new CloudflareError(`GET ${worker}/settings: HTTP ${status}`);
      }
      const found = (body.result.bindings as any[]).find(b => b.name === name);
      if (!found) return 'absent';
      return found.type === 'secret_text' ? 'secret' : 'plain';
    },
    async findKvNamespace(account, title) {
      for (let page = 1; ; page++) {
        const result = (await ok(`/accounts/${account}/storage/kv/namespaces?per_page=100&page=${page}`)) as any[];
        const match = result.find(n => n.title === title);
        if (match) return match.id as string;
        if (result.length < 100) return undefined;
      }
    },
    async createKvNamespace(account, title) {
      const result = await ok(`/accounts/${account}/storage/kv/namespaces`, {
        method: 'POST',
        body: JSON.stringify({ title }),
      });
      return result.id as string;
    },
    async queueNames(account) {
      const { status, body } = await call(`/accounts/${account}/queues?per_page=100`);
      if (status !== 200 || !Array.isArray(body?.result)) return undefined;
      return (body.result as any[]).map(q => q.queue_name as string);
    },
  };
}
