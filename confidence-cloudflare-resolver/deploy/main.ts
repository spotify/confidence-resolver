// The deployer's entry point: wires the real Cloudflare API, CDN, filesystem and wrangler into
// deploy(). Exit codes: 0 deployed, unchanged or built; 1 failed.

import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudflareApi } from './cloudflare';
import { readConfig } from './config';
import { deploy } from './deploy';
import { fetchModule } from './module-source';
import { wranglerRunner } from './wrangler';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const build = join(root, 'build');
const log = (message: string) => console.log(message);
const warn = (message: string) => console.warn(`warning: ${message}`);

try {
  const config = readConfig(process.env, warn);
  await mkdir(build, { recursive: true });
  const outcome = await deploy({
    config,
    cloudflare: cloudflareApi(config.cloudflareApiToken ?? ''),
    fetchModule: () =>
      fetchModule({
        clientSecret: config.clientSecret,
        encryptionKey: config.clientEncryptionKey,
        cdnUrl: config.cdnUrl,
        log,
      }),
    wrangler: wranglerRunner(root, {
      ...(config.cloudflareApiToken ? { CLOUDFLARE_API_TOKEN: config.cloudflareApiToken } : {}),
      ...(config.cloudflareAccountId ? { CLOUDFLARE_ACCOUNT_ID: config.cloudflareAccountId } : {}),
    }),
    writeFile: (path, data) => writeFile(path, data),
    readFile: path => readFile(path, 'utf8'),
    paths: {
      config: join(build, 'deploy.wrangler.toml'),
      module: join(build, 'module.wasm'),
      main: relative(build, join(root, 'worker', 'index.ts')),
    },
    log,
    warn,
    randomTokenKey: () => randomBytes(16).toString('base64'),
  });
  log(`Done: ${outcome}`);
} catch (error) {
  console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
  if (error instanceof Error && error.cause) console.error(`  cause: ${String(error.cause)}`);
  process.exitCode = 1;
}
