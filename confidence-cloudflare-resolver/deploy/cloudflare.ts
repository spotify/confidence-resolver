// The Cloudflare API calls the deployer makes besides `wrangler deploy`.

const API = 'https://api.cloudflare.com/client/v4';

export class CloudflareError extends Error {
  override name = 'CloudflareError';
}

export interface WorkerSettings {
  keyBinding: 'secret' | 'plain' | 'absent' | 'no-worker';
  deployConfigHash?: string;
}

export interface Cloudflare {
  accounts(): Promise<{ id: string; name: string }[]>;
  /** The account's workers.dev subdomain, or undefined if it has none. */
  subdomain(account: string): Promise<string | undefined>;
  /** True if the token may use this endpoint (HTTP 200). */
  canRead(account: string, path: string): Promise<boolean>;
  workerSettings(account: string, worker: string): Promise<WorkerSettings>;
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
    async workerSettings(account, worker) {
      const { status, body } = await call(`/accounts/${account}/workers/scripts/${worker}/settings`);
      if (status === 404) {
        // 10007: the script doesn't exist (as wrangler's isWorkerNotFoundError).
        if ((body?.errors ?? []).some((e: any) => e.code === 10007)) return { keyBinding: 'no-worker' };
        throw new CloudflareError(`GET ${worker}/settings: HTTP 404 without "worker not found"`);
      }
      if (status !== 200 || !Array.isArray(body?.result?.bindings)) {
        throw new CloudflareError(`GET ${worker}/settings: HTTP ${status}`);
      }
      const bindings = body.result.bindings as { name: string; type: string; text?: string }[];
      const key = bindings.find(b => b.name === 'RESOLVE_TOKEN_ENCRYPTION_KEY');
      const hash = bindings.find(b => b.name === 'DEPLOY_CONFIG_HASH' && b.type === 'plain_text');
      return {
        keyBinding: !key ? 'absent' : key.type === 'secret_text' ? 'secret' : 'plain',
        deployConfigHash: hash?.text,
      };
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
