// One deployer run: fetch the credential's module, deploy it if it changed, verify the deployed
// Worker answers for it, and roll back if it doesn't. Customers run it on a schedule.
//
// The post-deploy check is GET /v1/state:etag: the Worker warms the module (instantiates it and
// unpacks every bitset) before answering, so an answer carrying the new etag proves the module
// runs on workerd and fits in the isolate's memory.

import { createHmac } from 'node:crypto';
import type { Cloudflare, WorkerSettings } from './cloudflare';
import type { Config } from './config';
import type { Module } from './module-source';
import { checkModule } from './signatures';
import { type Runner, renderConfig, withSecretsFile } from './wrangler';

export interface Deps {
  config: Config;
  cloudflare: Cloudflare;
  fetchModule(): Promise<Module>;
  wrangler: Runner;
  writeFile(path: string, data: Uint8Array | string): Promise<void>;
  readFile(path: string): Promise<string>;
  /** Where the generated config and module go, and worker/index.ts relative to the config. */
  paths: { config: string; module: string; main: string };
  log(message: string): void;
  warn(message: string): void;
  randomTokenKey(): string;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** How long the deployed Worker gets to answer for the new module. Default 2 min. */
  verifyTimeoutMs?: number;
}

export type Outcome = 'deployed' | 'unchanged' | 'built';

export class DeployError extends Error {
  override name = 'DeployError';
}

interface State {
  etag?: string;
  version?: string;
  memoryBytes?: number;
}

export async function deploy(deps: Deps): Promise<Outcome> {
  const { config, cloudflare: cf, log } = deps;
  if (config.noDeploy && !config.cloudflareApiToken) return buildOffline(deps);
  const account = await resolveAccount(deps);
  await checkPermissions(deps, account);

  const url = await workersDevUrl(deps, account);
  const current = url ? await state(deps, url) : undefined;

  const module = await deps.fetchModule();
  log(`Module ${module.etag}: ${module.wasm.length} bytes`);
  const canSkip = current?.etag === module.etag && current.version === config.deployerVersion && !config.forceDeploy;
  if (config.noDeploy && canSkip) {
    log(`${config.workerName} already serves this module with deployer ${config.deployerVersion}; nothing to do`);
    return 'unchanged';
  }

  const append = config.wranglerConfigAppendFile ? await deps.readFile(config.wranglerConfigAppendFile) : undefined;
  const args: string[] = [];
  if (config.wranglerDeployTag) args.push('--tag', config.wranglerDeployTag);
  if (config.wranglerDeployMessage) args.push('--message', config.wranglerDeployMessage);
  args.push(...config.wranglerDeployArgs);
  if (!config.noDeploy && config.wranglerDeployArgsFile) {
    args.push(...lines(await deps.readFile(config.wranglerDeployArgsFile)));
  }
  // Key the fingerprint so the stored hash cannot be used to guess the resolve-token key.
  const deployConfigHash = (kvNamespaceId: string | undefined) =>
    createHmac('sha256', config.clientSecret)
      .update(
        JSON.stringify({
          allowedOrigin: config.allowedOrigin,
          forceApply: config.forceApply,
          stickyAssignments: config.stickyAssignments,
          kvNamespaceId,
          materializationTtlSeconds: config.materializationTtlSeconds,
          resolveTokenEncryptionKey: config.resolveTokenEncryptionKey,
          workersDev: config.workersDev,
          append,
          args,
        }),
      )
      .digest('hex');

  let settings: WorkerSettings;
  try {
    settings = await cf.workerSettings(account, config.workerName);
  } catch (error) {
    if (!canSkip) throw error;
    deps.warn('Could not read the Worker settings; skipping the config check until the next run');
    return 'unchanged';
  }
  const kvTitle = config.stickyAssignments
    ? `${config.workerNamePrefix ? `${config.workerNamePrefix}-` : ''}resolver-materializations`
    : undefined;
  let kvNamespaceId = kvTitle ? await cf.findKvNamespace(account, kvTitle) : undefined;
  if (canSkip && (!kvTitle || kvNamespaceId) && settings.deployConfigHash === deployConfigHash(kvNamespaceId)) {
    log(
      `${config.workerName} already serves this module with deployer ${config.deployerVersion} and matching config; nothing to do`,
    );
    return 'unchanged';
  }
  checkModule(module.wasm);

  const { keyBinding } = settings;
  const secrets: Record<string, string> = { CONFIDENCE_LOG_TOKEN: module.logToken };
  if (config.resolveTokenEncryptionKey) {
    secrets.RESOLVE_TOKEN_ENCRYPTION_KEY = config.resolveTokenEncryptionKey;
  } else if (keyBinding === 'plain') {
    // A deploy drops plaintext vars, and the value can't be carried over as a secret from here.
    throw new DeployError(
      'RESOLVE_TOKEN_ENCRYPTION_KEY is a plaintext var on the Worker; set RESOLVE_TOKEN_ENCRYPTION_KEY to its value to store it as a secret',
    );
  } else if (keyBinding !== 'secret') {
    log('Generating RESOLVE_TOKEN_ENCRYPTION_KEY');
    secrets.RESOLVE_TOKEN_ENCRYPTION_KEY = deps.randomTokenKey();
  }

  if (kvTitle && !kvNamespaceId) {
    log(`Creating KV namespace ${kvTitle}`);
    kvNamespaceId = await cf.createKvNamespace(account, kvTitle);
  }
  await writeBuild(
    deps,
    module,
    account,
    kvNamespaceId,
    append,
    config.noDeploy ? undefined : deployConfigHash(kvNamespaceId),
  );
  await noticeRetiredResources(deps, account);
  if (config.noDeploy) {
    log(`NO_DEPLOY is set: wrote ${deps.paths.config} and ${deps.paths.module}, not deploying`);
    return 'built';
  }

  await withSecretsFile(secrets, path =>
    deps.wrangler(['deploy', '-c', deps.paths.config, ...args, '--secrets-file', path]),
  );

  if (!url) {
    deps.warn('Deployed without verification: no workers.dev URL to check');
    return 'deployed';
  }
  try {
    const verified = await verify(deps, url, module.etag);
    log(`Verified: ${url} serves ${module.etag} (${mib(verified.memoryBytes)} of module memory, warmed)`);
  } catch (error) {
    if (keyBinding === 'no-worker') throw error; // a first deploy has nothing to roll back to
    deps.warn(`Verification failed, rolling back: ${error instanceof Error ? error.message : String(error)}`);
    await deps.wrangler([
      'rollback',
      '-c',
      deps.paths.config,
      '-y',
      '-m',
      `confidence deployer: ${module.etag} failed verification`,
    ]);
    throw new DeployError(`the new version failed verification and was rolled back`, { cause: error });
  }
  return 'deployed';
}

/**
 * NO_DEPLOY without CLOUDFLARE_API_TOKEN: fetch and check the module and write the Worker's config,
 * touching no Cloudflare API. The result runs under `wrangler dev`, which is how the e2e tests run
 * what the image builds. With sticky assignments the KV binding gets a placeholder id, which local
 * KV accepts.
 */
async function buildOffline(deps: Deps): Promise<Outcome> {
  const { config, log } = deps;
  const module = await deps.fetchModule();
  log(`Module ${module.etag}: ${module.wasm.length} bytes`);
  checkModule(module.wasm);
  const append = config.wranglerConfigAppendFile ? await deps.readFile(config.wranglerConfigAppendFile) : undefined;
  await writeBuild(deps, module, config.cloudflareAccountId, config.stickyAssignments ? 'local' : undefined, append);
  log(`NO_DEPLOY without CLOUDFLARE_API_TOKEN: wrote ${deps.paths.config} and ${deps.paths.module} offline`);
  return 'built';
}

async function writeBuild(
  { config, paths, writeFile }: Deps,
  module: Module,
  accountId: string | undefined,
  kvNamespaceId: string | undefined,
  append: string | undefined,
  deployConfigHash?: string,
): Promise<void> {
  await writeFile(paths.module, module.wasm);
  await writeFile(
    paths.config,
    renderConfig({
      name: config.workerName,
      accountId,
      main: paths.main,
      kvNamespaceId,
      workersDev: config.workersDev,
      vars: {
        RESOLVER_STATE_ETAG: module.etag,
        DEPLOYER_VERSION: config.deployerVersion,
        DEPLOY_CONFIG_HASH: deployConfigHash,
        ALLOWED_ORIGIN: config.allowedOrigin,
        FORCE_APPLY: config.forceApply,
        MATERIALIZATION_TTL_SECONDS: config.materializationTtlSeconds,
      },
      append,
    }),
  );
}

async function resolveAccount({ config, cloudflare, log }: Deps): Promise<string> {
  if (config.cloudflareAccountId) return config.cloudflareAccountId;
  const accounts = await cloudflare.accounts();
  if (accounts.length === 1) {
    log(`Cloudflare account: ${accounts[0]!.name} (${accounts[0]!.id})`);
    return accounts[0]!.id;
  }
  if (accounts.length === 0) throw new DeployError('CLOUDFLARE_API_TOKEN has no accounts');
  throw new DeployError(
    `CLOUDFLARE_API_TOKEN has ${accounts.length} accounts; set CLOUDFLARE_ACCOUNT_ID to one of: ${accounts.map(a => `${a.id} (${a.name})`).join(', ')}`,
  );
}

async function checkPermissions({ config, cloudflare }: Deps, account: string): Promise<void> {
  const needed: [string, string][] = [['/workers/scripts', 'Account > Workers Scripts > Edit']];
  if (config.stickyAssignments) needed.push(['/storage/kv/namespaces', 'Account > Workers KV Storage > Edit']);
  const missing: string[] = [];
  for (const [path, permission] of needed) if (!(await cloudflare.canRead(account, path))) missing.push(permission);
  if (missing.length > 0) {
    throw new DeployError(
      `CLOUDFLARE_API_TOKEN lacks ${missing.join(' and ')} on account ${account} (a token for another account fails this way too)`,
    );
  }
}

/** The Worker's workers.dev URL, which skipping and verifying need; undefined (with a warning) without one. */
async function workersDevUrl(deps: Deps, account: string): Promise<string | undefined> {
  if (!deps.config.workersDev) {
    deps.warn('WORKERS_DEV is false: the deploy can be neither skipped nor verified');
    return undefined;
  }
  const subdomain = await deps.cloudflare.subdomain(account);
  if (subdomain) return `https://${deps.config.workerName}.${subdomain}.workers.dev`;
  deps.warn('The account has no workers.dev subdomain: the deploy can be neither skipped nor verified');
  return undefined;
}

async function state(deps: Deps, url: string): Promise<State | undefined> {
  try {
    const response = await (deps.fetch ?? fetch)(`${url}/v1/state:etag`, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    return (await response.json()) as State;
  } catch {
    return undefined;
  }
}

async function verify(deps: Deps, url: string, etag: string): Promise<State> {
  const sleep = deps.sleep ?? (ms => new Promise<void>(r => setTimeout(r, ms)));
  const deadline = Date.now() + (deps.verifyTimeoutMs ?? 120_000);
  let last = 'no answer';
  for (;;) {
    const s = await state(deps, url);
    if (s?.etag === etag && s.version === deps.config.deployerVersion) return s;
    last = s ? `serving ${s.etag} (deployer ${s.version})` : 'no successful answer';
    if (Date.now() >= deadline) throw new DeployError(`${url}/v1/state:etag: ${last}`);
    await sleep(3_000);
  }
}

/** Points out what the previous deployer created and this one no longer uses. Never deletes. */
async function noticeRetiredResources({ config, cloudflare, warn }: Deps, account: string): Promise<void> {
  const p = config.workerNamePrefix ? `${config.workerNamePrefix}-` : '';
  const found: string[] = [];
  try {
    const queues = await cloudflare.queueNames(account);
    for (const q of queues ?? []) {
      if (q === `${p}events-queue` || q === `${p}flag-logs-queue` || q.startsWith(`${p}flag-logs-queue-`)) {
        found.push(`queue ${q}`);
      }
    }
    const metrics = await cloudflare.findKvNamespace(account, `${p}resolver-metrics`);
    if (metrics) found.push(`KV namespace ${p}resolver-metrics`);
  } catch {
    return; // best effort: a token without these permissions just gets no notice
  }
  if (found.length > 0) {
    warn(`No longer used by the resolver; delete when convenient: ${found.join(', ')}`);
  }
}

function lines(text: string): string[] {
  return text
    .split('\n')
    .map(l => l.trim())
    .filter(l => l !== '');
}

function mib(bytes: number | undefined): string {
  return bytes === undefined ? '?' : `${(bytes / 2 ** 20).toFixed(1)} MiB`;
}
