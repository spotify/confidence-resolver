import { describe, expect, it } from 'vitest';
import { readConfig } from './config';
import { renderConfig } from './wrangler';

const base = {
  CLOUDFLARE_API_TOKEN: 't',
  CONFIDENCE_CLIENT_SECRET: 's',
  CONFIDENCE_CLIENT_ENCRYPTION_KEY: 'k',
};

describe('readConfig', () => {
  it('requires the credentials, explaining the new key', () => {
    expect(() => readConfig({ ...base, CONFIDENCE_CLIENT_ENCRYPTION_KEY: ' ' }, () => {})).toThrow(
      /CONFIDENCE_CLIENT_ENCRYPTION_KEY must be set \(new in this version/,
    );
    expect(() => readConfig({ ...base, CLOUDFLARE_API_TOKEN: undefined }, () => {})).toThrow(/CLOUDFLARE_API_TOKEN/);
  });

  it('makes the API token optional with NO_DEPLOY', () => {
    expect(readConfig({ ...base, CLOUDFLARE_API_TOKEN: undefined, NO_DEPLOY: '1' }, () => {}).cloudflareApiToken).toBe(
      undefined,
    );
  });

  it('names the worker after the prefix', () => {
    expect(readConfig(base, () => {}).workerName).toBe('confidence-cloudflare-resolver');
    expect(readConfig({ ...base, WORKER_NAME_PREFIX: 'eu' }, () => {}).workerName).toBe(
      'eu-confidence-cloudflare-resolver',
    );
  });

  it('warns about retired settings', () => {
    const warnings: string[] = [];
    readConfig({ ...base, ENABLE_METRICS: '1', FLAG_LOG_SINK: 'queue' }, w => warnings.push(w));
    expect(warnings).toEqual([
      'ENABLE_METRICS is no longer used and is ignored',
      'FLAG_LOG_SINK is no longer used and is ignored',
    ]);
  });

  it('splits deploy args by line and validates the TTL', () => {
    expect(
      readConfig({ ...base, WRANGLER_DEPLOY_ARGS: '--minify\n\n --dry-run ' }, () => {}).wranglerDeployArgs,
    ).toEqual(['--minify', '--dry-run']);
    expect(() => readConfig({ ...base, MATERIALIZATION_TTL_SECONDS: '0' }, () => {})).toThrow(/positive integer/);
  });

  it('keeps workers.dev on unless WORKERS_DEV is false', () => {
    expect(readConfig(base, () => {}).workersDev).toBe(true);
    expect(readConfig({ ...base, WORKERS_DEV: 'False' }, () => {}).workersDev).toBe(false);
    expect(() => readConfig({ ...base, WORKERS_DEV: 'no' }, () => {})).toThrow(/true or false/);
  });
});

describe('renderConfig', () => {
  const config = {
    name: 'w',
    accountId: 'a',
    main: '../worker/index.ts',
    workersDev: true,
    vars: { RESOLVER_STATE_ETAG: '"e1"', ALLOWED_ORIGIN: undefined },
  };

  it('writes vars, skipping unset ones, and the KV binding', () => {
    const toml = renderConfig({ ...config, kvNamespaceId: 'kv1' });
    expect(toml).toContain('RESOLVER_STATE_ETAG = "\\"e1\\""');
    expect(toml).not.toContain('ALLOWED_ORIGIN');
    expect(toml).toContain('[[kv_namespaces]]\nbinding = "CONFIDENCE_MATERIALIZATIONS_KV"\nid = "kv1"');
  });

  it('sets workers_dev, so appended routes do not turn the workers.dev URL off', () => {
    const toml = renderConfig({ ...config, append: '[[routes]]\npattern = "x/*"\n' });
    expect(toml).toMatch(/^workers_dev = true$/m);
    expect(toml.indexOf('workers_dev')).toBeLessThan(toml.indexOf('[observability]'));
    expect(renderConfig({ ...config, workersDev: false })).toMatch(/^workers_dev = false$/m);
  });

  it('appends tables, but not top-level keys', () => {
    expect(renderConfig({ ...config, append: '# routes\n[[routes]]\npattern = "x/*"\n' })).toMatch(
      /\[\[routes\]\]\npattern = "x\/\*"\n$/,
    );
    expect(() => renderConfig({ ...config, append: 'workers_dev = false' })).toThrow(/table header/);
  });
});
