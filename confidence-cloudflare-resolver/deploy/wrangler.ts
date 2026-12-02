// Generates the Worker's wrangler.toml and runs wrangler. Secrets never go into the config: they
// are uploaded with the version through --secrets-file, which adds to the Worker's existing
// secrets and never deletes one.

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const COMPATIBILITY_DATE = '2025-01-28';

export interface WorkerConfig {
  name: string;
  /** Omitted for an offline build. */
  accountId?: string;
  /** Path to worker/index.ts, relative to the config file. */
  main: string;
  kvNamespaceId?: string;
  /** Written explicitly: wrangler turns workers.dev off when it is unset and routes exist. */
  workersDev: boolean;
  vars: Record<string, string | undefined>;
  /** TOML appended verbatim (WRANGLER_CONFIG_APPEND_FILE); must start with a table header. */
  append?: string;
}

export function renderConfig(c: WorkerConfig): string {
  const lines = [
    `name = ${str(c.name)}`,
    `main = ${str(c.main)}`,
    ...(c.accountId ? [`account_id = ${str(c.accountId)}`] : []),
    `compatibility_date = ${str(COMPATIBILITY_DATE)}`,
    `workers_dev = ${c.workersDev}`,
    '',
    '[observability]',
    'enabled = true',
  ];
  if (c.kvNamespaceId) {
    lines.push('', '[[kv_namespaces]]', 'binding = "CONFIDENCE_MATERIALIZATIONS_KV"', `id = ${str(c.kvNamespaceId)}`);
  }
  lines.push('', '[vars]');
  for (const [key, value] of Object.entries(c.vars)) if (value !== undefined) lines.push(`${key} = ${str(value)}`);
  if (c.append !== undefined) {
    const first = c.append.split('\n').find(l => l.trim() !== '' && !l.trim().startsWith('#'));
    if (first !== undefined && !first.trim().startsWith('[')) {
      throw new Error(
        'WRANGLER_CONFIG_APPEND_FILE must start with a table header such as [[routes]] or [observability.logs]: top-level keys cannot be appended after [vars]',
      );
    }
    lines.push('', c.append.trimEnd());
  }
  return lines.join('\n') + '\n';
}

/** A TOML basic string; JSON's escapes are a subset of TOML's for these values. */
function str(value: string): string {
  return JSON.stringify(value);
}

export interface Runner {
  /** Runs wrangler with `args`, streaming its output; rejects on a nonzero exit. */
  (args: string[]): Promise<void>;
}

export function wranglerRunner(cwd: string, env: Record<string, string>): Runner {
  return args =>
    new Promise((resolve, reject) => {
      const child = spawn('yarn', ['wrangler', ...args], {
        cwd,
        stdio: 'inherit',
        env: { ...process.env, ...env, WRANGLER_SEND_METRICS: 'false' },
      });
      child.on('error', reject);
      child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`wrangler ${args[0]} exited with ${code}`))));
    });
}

/** Runs `fn` with a 0600 JSON secrets file that is removed on every exit path. */
export async function withSecretsFile<T>(
  secrets: Record<string, string>,
  fn: (path: string) => Promise<T>,
): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'confidence-deployer-'));
  try {
    const path = join(dir, 'secrets.json');
    await writeFile(path, JSON.stringify(secrets), { mode: 0o600 });
    return await fn(path);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
