// The deployer's settings, from the environment. Names follow the previous deployer where the
// setting still exists; see the README for what changed.

export interface Config {
  /** Optional with NO_DEPLOY: without it the deployer builds offline (see deploy.ts). */
  cloudflareApiToken?: string;
  cloudflareAccountId?: string;
  clientSecret: string;
  clientEncryptionKey: string;
  /** `<prefix>-confidence-cloudflare-resolver`, or `confidence-cloudflare-resolver`. */
  workerName: string;
  workerNamePrefix?: string;
  allowedOrigin?: string;
  forceApply?: string;
  stickyAssignments: boolean;
  materializationTtlSeconds?: string;
  resolveTokenEncryptionKey?: string;
  forceDeploy: boolean;
  noDeploy: boolean;
  /** WORKERS_DEV, default true: the deployer skips and verifies through the workers.dev URL. */
  workersDev: boolean;
  wranglerConfigAppendFile?: string;
  wranglerDeployTag?: string;
  wranglerDeployMessage?: string;
  /** From WRANGLER_DEPLOY_ARGS (newline-separated) and WRANGLER_DEPLOY_ARGS_FILE, in that order. */
  wranglerDeployArgs: string[];
  wranglerDeployArgsFile?: string;
  cdnUrl?: string;
  /** Baked into the image; a change redeploys even when the module is unchanged. */
  deployerVersion: string;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** Variables the previous deployer read that no longer do anything. */
const RETIRED = [
  'ENABLE_METRICS',
  'ENABLE_APPLY_DEDUP',
  'FLAG_LOG_SINK',
  'FLAG_LOGS_QUEUE_COUNT',
  'FLAG_LOGS_CONSUMER_CONCURRENCY',
  'SKIP_PREFLIGHT_TEST',
  'CONFIDENCE_RESOLVER_STATE_URL',
];

export function readConfig(env: Record<string, string | undefined>, warn: (message: string) => void): Config {
  const get = (name: string) => {
    const value = env[name]?.trim();
    return value === '' ? undefined : value;
  };
  const required = (name: string, hint = '') => {
    const value = get(name);
    if (value === undefined) throw new ConfigError(`${name} must be set${hint}`);
    return value;
  };
  for (const name of RETIRED) {
    if (get(name) !== undefined) warn(`${name} is no longer used and is ignored`);
  }
  const prefix = get('WORKER_NAME_PREFIX');
  const ttl = get('MATERIALIZATION_TTL_SECONDS');
  if (ttl !== undefined && !/^[1-9]\d*$/.test(ttl)) {
    throw new ConfigError('MATERIALIZATION_TTL_SECONDS must be a positive integer');
  }
  const noDeploy = get('NO_DEPLOY') !== undefined;
  const workersDev = get('WORKERS_DEV')?.toLowerCase() ?? 'true';
  if (workersDev !== 'true' && workersDev !== 'false') throw new ConfigError('WORKERS_DEV must be true or false');
  return {
    cloudflareApiToken: noDeploy ? get('CLOUDFLARE_API_TOKEN') : required('CLOUDFLARE_API_TOKEN'),
    cloudflareAccountId: get('CLOUDFLARE_ACCOUNT_ID'),
    clientSecret: required('CONFIDENCE_CLIENT_SECRET'),
    clientEncryptionKey: required(
      'CONFIDENCE_CLIENT_ENCRYPTION_KEY',
      ' (new in this version: the flag module is encrypted with it; find it next to the client secret)',
    ),
    workerName: prefix ? `${prefix}-confidence-cloudflare-resolver` : 'confidence-cloudflare-resolver',
    workerNamePrefix: prefix,
    allowedOrigin: get('CONFIDENCE_RESOLVER_ALLOWED_ORIGIN'),
    forceApply: get('FORCE_APPLY'),
    stickyAssignments: get('ENABLE_STICKY_ASSIGNMENTS') !== undefined,
    materializationTtlSeconds: ttl,
    resolveTokenEncryptionKey: get('RESOLVE_TOKEN_ENCRYPTION_KEY'),
    forceDeploy: get('FORCE_DEPLOY') !== undefined,
    noDeploy,
    workersDev: workersDev === 'true',
    wranglerConfigAppendFile: get('WRANGLER_CONFIG_APPEND_FILE'),
    wranglerDeployTag: get('WRANGLER_DEPLOY_TAG'),
    wranglerDeployMessage: get('WRANGLER_DEPLOY_MESSAGE'),
    wranglerDeployArgs: (get('WRANGLER_DEPLOY_ARGS') ?? '')
      .split('\n')
      .map(a => a.trim())
      .filter(a => a !== ''),
    wranglerDeployArgsFile: get('WRANGLER_DEPLOY_ARGS_FILE'),
    cdnUrl: get('CONFIDENCE_MODULE_CDN_URL'),
    deployerVersion: get('DEPLOYER_VERSION') ?? 'dev',
  };
}
