import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Cloudflare, WorkerSettings } from './cloudflare';
import { readConfig } from './config';
import { deploy, type Deps } from './deploy';

const wasm = new Uint8Array(
  readFileSync(new URL('../../openfeature-provider/testdata/modules/basic-st.wasm', import.meta.url)),
);

interface World {
  accounts?: { id: string; name: string }[];
  subdomain?: string;
  denied?: string[];
  keyBinding?: WorkerSettings['keyBinding'];
  deployConfigHash?: string;
  kv?: Map<string, string>;
  queues?: string[];
  /** What GET /v1/state:etag answers before and after the deploy. */
  before?: { etag: string; version: string } | number;
  after?: { etag: string; version: string } | number;
}

function setup(world: World = {}, env: Record<string, string> = {}) {
  const events: string[] = [];
  const files = new Map<string, string | Uint8Array>();
  const secretsUploaded: Record<string, string>[] = [];
  let deployed = false;
  const kv = world.kv ?? new Map<string, string>();
  const cloudflare: Cloudflare = {
    accounts: async () => world.accounts ?? [{ id: 'acc', name: 'Acme' }],
    subdomain: async () => ('subdomain' in world ? world.subdomain : 'acme'),
    canRead: async (_, path) => !(world.denied ?? []).includes(path),
    workerSettings: async () => ({
      keyBinding: world.keyBinding ?? 'secret',
      deployConfigHash: world.deployConfigHash,
    }),
    findKvNamespace: async (_, title) => kv.get(title),
    createKvNamespace: async (_, title) => {
      events.push(`create kv ${title}`);
      kv.set(title, 'kv-new');
      return 'kv-new';
    },
    queueNames: async () => world.queues,
  };
  const fetch = (async (url: string) => {
    expect(url).toMatch(/^https:\/\/[a-z-]+\.acme\.workers\.dev\/v1\/state:etag$/);
    const answer = deployed ? (world.after ?? { etag: '"new"', version: '2.0.0' }) : world.before;
    if (answer === undefined) return new Response('', { status: 404 });
    if (typeof answer === 'number') return new Response('', { status: answer });
    return Response.json({ ...answer, memoryBytes: 2 ** 21 });
  }) as unknown as typeof globalThis.fetch;
  const deps: Deps = {
    config: readConfig(
      {
        CLOUDFLARE_API_TOKEN: 't',
        CONFIDENCE_CLIENT_SECRET: 's',
        CONFIDENCE_CLIENT_ENCRYPTION_KEY: 'k',
        DEPLOYER_VERSION: '2.0.0',
        ...env,
      },
      () => {},
    ),
    cloudflare,
    fetchModule: async () => ({ wasm, logToken: 'jwt', etag: '"new"' }),
    wrangler: async args => {
      events.push(`wrangler ${args[0]}`);
      if (args[0] === 'deploy') {
        const file = args[args.indexOf('--secrets-file') + 1]!;
        secretsUploaded.push(JSON.parse(readFileSync(file, 'utf8')));
        deployed = true;
      }
    },
    writeFile: async (path, data) => void files.set(path, data),
    readFile: async path => `contents of ${path}`,
    paths: { config: 'build/deploy.wrangler.toml', module: 'build/module.wasm', main: '../worker/index.ts' },
    log: m => events.push(`log ${m}`),
    warn: m => events.push(`warn ${m}`),
    randomTokenKey: () => 'generated-key',
    fetch,
    sleep: async () => {},
    verifyTimeoutMs: 0,
  };
  return { deps, events, files, secretsUploaded, toml: () => files.get('build/deploy.wrangler.toml') as string };
}

describe('deploy', () => {
  it('deploys a changed module with its log token, and verifies it', async () => {
    const { deps, events, files, secretsUploaded, toml } = setup({ before: { etag: '"old"', version: '2.0.0' } });
    expect(await deploy(deps)).toBe('deployed');
    expect(files.get('build/module.wasm')).toBe(wasm);
    expect(toml()).toContain('RESOLVER_STATE_ETAG = "\\"new\\""');
    expect(toml()).toContain('DEPLOYER_VERSION = "2.0.0"');
    expect(toml()).toContain('account_id = "acc"');
    expect(toml()).not.toContain('jwt');
    expect(secretsUploaded).toEqual([{ CONFIDENCE_LOG_TOKEN: 'jwt' }]);
    expect(events).toContain(
      'log Verified: https://confidence-cloudflare-resolver.acme.workers.dev serves "new" (2.0 MiB of module memory, warmed)',
    );
  });

  const unchangedModule = { before: { etag: '"new"', version: '2.0.0' } };
  const configHash = (toml: string) => /DEPLOY_CONFIG_HASH = "([a-f0-9]{64})"/.exec(toml)?.[1];

  it('skips when the module, deployer and stored config match', async () => {
    const first = setup();
    await deploy(first.deps);
    const hash = configHash(first.toml());
    expect(hash).toBeDefined();
    const { deps, events } = setup({ ...unchangedModule, deployConfigHash: hash });
    expect(await deploy(deps)).toBe('unchanged');
    expect(events.filter(e => e.startsWith('wrangler'))).toEqual([]);
  });

  it('redeploys an existing Worker without a stored config hash', async () => {
    const { deps, toml } = setup(unchangedModule);
    expect(await deploy(deps)).toBe('deployed');
    expect(configHash(toml())).toBeDefined();
  });

  it.each(['CONFIDENCE_RESOLVER_ALLOWED_ORIGIN', 'RESOLVE_TOKEN_ENCRYPTION_KEY', 'CONFIDENCE_CLIENT_SECRET'])(
    'redeploys an unchanged module when %s changes',
    async name => {
      const first = setup({}, { [name]: 'previous-value' });
      await deploy(first.deps);
      const previousHash = configHash(first.toml());
      const next = setup({ ...unchangedModule, deployConfigHash: previousHash }, { [name]: 'new-value' });
      expect(await deploy(next.deps)).toBe('deployed');
      expect(configHash(next.toml())).not.toBe(previousHash);
      if (name !== 'CONFIDENCE_RESOLVER_ALLOWED_ORIGIN') expect(next.toml()).not.toContain('new-value');
    },
  );

  it.each([
    ['WRANGLER_CONFIG_APPEND_FILE', '[observability.logs]\nenabled = false', '[observability.logs]\nenabled = true'],
    ['WRANGLER_DEPLOY_ARGS_FILE', '--minify', '--keep-vars'],
  ])('redeploys when the contents of %s change', async (name, previous, latest) => {
    const env = { [name]: 'same-path' };
    const first = setup({}, env);
    first.deps.readFile = async () => previous;
    await deploy(first.deps);
    const next = setup({ ...unchangedModule, deployConfigHash: configHash(first.toml()) }, env);
    next.deps.readFile = async () => latest;
    expect(await deploy(next.deps)).toBe('deployed');
  });

  it('does not force a redeploy when settings cannot be read for an unchanged module', async () => {
    const { deps, events } = setup(unchangedModule);
    deps.cloudflare.workerSettings = async () => {
      throw new Error('HTTP 503');
    };
    expect(await deploy(deps)).toBe('unchanged');
    expect(events.filter(e => e.startsWith('wrangler'))).toEqual([]);
  });

  it('redeploys an unchanged module for a new deployer, or when forced', async () => {
    const first = setup();
    await deploy(first.deps);
    const deployConfigHash = configHash(first.toml());
    expect(await deploy(setup({ before: { etag: '"new"', version: '1.0.0' }, deployConfigHash }).deps)).toBe(
      'deployed',
    );
    expect(await deploy(setup({ ...unchangedModule, deployConfigHash }, { FORCE_DEPLOY: '1' }).deps)).toBe('deployed');
  });

  it('redeploys a Worker that fails to answer, even for the same module', async () => {
    expect(await deploy(setup({ before: 500 }).deps)).toBe('deployed');
  });

  it('generates the token key only when the Worker has none', async () => {
    for (const keyBinding of ['absent', 'no-worker'] as const) {
      const { deps, secretsUploaded } = setup({ keyBinding });
      await deploy(deps);
      expect(secretsUploaded[0]).toEqual({
        CONFIDENCE_LOG_TOKEN: 'jwt',
        RESOLVE_TOKEN_ENCRYPTION_KEY: 'generated-key',
      });
    }
    const { deps, secretsUploaded } = setup({ keyBinding: 'secret' }, { RESOLVE_TOKEN_ENCRYPTION_KEY: 'mine' });
    await deploy(deps);
    expect(secretsUploaded[0]!.RESOLVE_TOKEN_ENCRYPTION_KEY).toBe('mine');
  });

  it('refuses to replace a plaintext token key', async () => {
    await expect(deploy(setup({ keyBinding: 'plain' }).deps)).rejects.toThrow(/plaintext var/);
  });

  it('fails without generating a key when the Worker cannot be inspected', async () => {
    const { deps, events } = setup();
    deps.cloudflare.workerSettings = async () => {
      throw new Error('HTTP 503');
    };
    await expect(deploy(deps)).rejects.toThrow('HTTP 503');
    expect(events.filter(e => e.startsWith('wrangler'))).toEqual([]);
  });

  it('rolls back a version that fails verification', async () => {
    const { deps, events } = setup({ before: { etag: '"old"', version: '2.0.0' }, after: 500 });
    await expect(deploy(deps)).rejects.toThrow(/failed verification and was rolled back/);
    expect(events.filter(e => e.startsWith('wrangler'))).toEqual(['wrangler deploy', 'wrangler rollback']);
  });

  it('cannot roll back a first deploy', async () => {
    const { deps, events } = setup({ keyBinding: 'no-worker', after: { etag: '"old"', version: '2.0.0' } });
    await expect(deploy(deps)).rejects.toThrow(/serving "old"/);
    expect(events.filter(e => e.startsWith('wrangler'))).toEqual(['wrangler deploy']);
  });

  it('deploys unverified without a workers.dev subdomain', async () => {
    const { deps, events } = setup({ subdomain: undefined });
    expect(await deploy(deps)).toBe('deployed');
    expect(events).toContain('warn Deployed without verification: no workers.dev URL to check');
  });

  it('deploys unverified, without checking the workers.dev URL, with WORKERS_DEV=false', async () => {
    const { deps, events } = setup({ before: { etag: '"new"', version: '2.0.0' } }, { WORKERS_DEV: 'false' });
    expect(await deploy(deps)).toBe('deployed');
    expect(events).toContain('warn WORKERS_DEV is false: the deploy can be neither skipped nor verified');
    expect(events).toContain('warn Deployed without verification: no workers.dev URL to check');
    expect(events.filter(e => e.startsWith('wrangler'))).toEqual(['wrangler deploy']);
  });

  it('requires one account, or CLOUDFLARE_ACCOUNT_ID', async () => {
    const two = [
      { id: 'a1', name: 'One' },
      { id: 'a2', name: 'Two' },
    ];
    await expect(deploy(setup({ accounts: two }).deps)).rejects.toThrow(
      /set CLOUDFLARE_ACCOUNT_ID to one of: a1 \(One\), a2 \(Two\)/,
    );
    const { deps, toml } = setup({ accounts: two }, { CLOUDFLARE_ACCOUNT_ID: 'a2' });
    await deploy(deps);
    expect(toml()).toContain('account_id = "a2"');
  });

  it('names missing token permissions', async () => {
    await expect(deploy(setup({ denied: ['/workers/scripts'] }).deps)).rejects.toThrow(/Workers Scripts > Edit/);
    await expect(
      deploy(setup({ denied: ['/storage/kv/namespaces'] }, { ENABLE_STICKY_ASSIGNMENTS: '1' }).deps),
    ).rejects.toThrow(/Workers KV Storage > Edit/);
  });

  it('binds the materializations KV namespace, creating it once', async () => {
    const kv = new Map<string, string>();
    const first = setup({ kv }, { ENABLE_STICKY_ASSIGNMENTS: '1', WORKER_NAME_PREFIX: 'eu' });
    await deploy(first.deps);
    expect(first.events).toContain('create kv eu-resolver-materializations');
    expect(first.toml()).toContain('id = "kv-new"');
    const second = setup(
      { ...unchangedModule, kv, deployConfigHash: configHash(first.toml()) },
      { ENABLE_STICKY_ASSIGNMENTS: '1', WORKER_NAME_PREFIX: 'eu' },
    );
    expect(await deploy(second.deps)).toBe('unchanged');
    expect(second.events.filter(e => e.startsWith('create kv'))).toEqual([]);
  });

  it.each([
    ['deleted', undefined],
    ['replaced', 'kv-replacement'],
  ])('redeploys when the sticky KV namespace is %s', async (_, replacement) => {
    const title = 'resolver-materializations';
    const env = { ENABLE_STICKY_ASSIGNMENTS: '1' };
    const first = setup({ kv: new Map([[title, 'kv-old']]) }, env);
    await deploy(first.deps);

    const kv = replacement ? new Map([[title, replacement]]) : new Map<string, string>();
    const next = setup({ ...unchangedModule, kv, deployConfigHash: configHash(first.toml()) }, env);
    expect(await deploy(next.deps)).toBe('deployed');
    expect(next.toml()).toContain(`id = "${replacement ?? 'kv-new'}"`);
  });

  it('points out retired resources without touching them', async () => {
    const { deps, events } = setup({
      queues: ['flag-logs-queue', 'flag-logs-queue-2', 'events-queue', 'unrelated'],
      kv: new Map([['resolver-metrics', 'kv-m']]),
    });
    await deploy(deps);
    expect(events).toContain(
      'warn No longer used by the resolver; delete when convenient: queue flag-logs-queue, queue flag-logs-queue-2, queue events-queue, KV namespace resolver-metrics',
    );
  });

  it('passes deploy args through, and stops before deploying with NO_DEPLOY', async () => {
    const { deps } = setup(
      {},
      { WRANGLER_DEPLOY_TAG: 'v2', WRANGLER_DEPLOY_ARGS: '--minify', WRANGLER_DEPLOY_ARGS_FILE: 'args.txt' },
    );
    const seen: string[][] = [];
    const inner = deps.wrangler;
    deps.wrangler = async args => {
      seen.push(args);
      await inner(args);
    };
    await deploy(deps);
    expect(seen[0]!.slice(0, 6)).toEqual(['deploy', '-c', 'build/deploy.wrangler.toml', '--tag', 'v2', '--minify']);
    expect(seen[0]).toContain('contents of args.txt');
    const noDeploy = setup({}, { NO_DEPLOY: '1', WRANGLER_DEPLOY_ARGS_FILE: 'args.txt' });
    noDeploy.deps.readFile = async () => {
      throw new Error('NO_DEPLOY should not read deploy arguments');
    };
    expect(await deploy(noDeploy.deps)).toBe('built');
    expect(noDeploy.events.filter(e => e.startsWith('wrangler'))).toEqual([]);
  });

  it('builds offline with NO_DEPLOY and no API token, touching no Cloudflare API', async () => {
    const { deps, events, files, toml } = setup(
      {},
      { NO_DEPLOY: '1', CLOUDFLARE_API_TOKEN: '', ENABLE_STICKY_ASSIGNMENTS: '1' },
    );
    deps.cloudflare = new Proxy({} as Cloudflare, {
      get: (_, name) => () => Promise.reject(new Error(`called the Cloudflare API: ${String(name)}`)),
    });
    deps.fetch = (async () => {
      throw new Error('fetched the Worker');
    }) as unknown as typeof fetch;
    expect(await deploy(deps)).toBe('built');
    expect(files.get('build/module.wasm')).toBe(wasm);
    expect(toml()).not.toContain('account_id');
    expect(toml()).toContain('binding = "CONFIDENCE_MATERIALIZATIONS_KV"\nid = "local"');
    expect(toml()).toContain('RESOLVER_STATE_ETAG = "\\"new\\""');
    expect(events.filter(e => e.startsWith('wrangler') || e.startsWith('warn'))).toEqual([]);
  });

  it('rejects a module whose signatures do not match before deploying', async () => {
    const { deps, events } = setup();
    deps.fetchModule = async () => ({
      wasm: new Uint8Array(
        readFileSync(new URL('../../openfeature-provider/testdata/modules/basic.wasm', import.meta.url)),
      ),
      logToken: 'jwt',
      etag: '"new"',
    });
    await expect(deploy(deps)).rejects.toThrow(/threaded variant/);
    expect(events.filter(e => e.startsWith('wrangler'))).toEqual([]);
  });
});
