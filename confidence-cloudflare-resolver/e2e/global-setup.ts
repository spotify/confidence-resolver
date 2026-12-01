// Runs what the deployer image builds: the bundled deployer (build/deployer.mjs) with NO_DEPLOY and
// no API token, which fetches the e2e credential's module and writes build/deploy.wrangler.toml and
// build/module.wasm; then `wrangler dev` on that config, with local KV seeded for the sticky test.
//
// Flag logs go to real ingestion through a recording proxy, so the tests can check that ingestion
// accepted them. The Worker's output goes to a file the tests read for reported failures.

import { type ChildProcess, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TestProject } from 'vitest/node';
import { fetchModule } from '../deploy/module-source';
import { DEFAULT_INGEST_URL } from '../worker/logs/ingest';
import { STICKY } from './fixtures';

declare module 'vitest' {
  export interface ProvidedContext {
    workerUrl: string;
    noKvWorkerUrl: string;
    ingestUrl: string;
    workerLogs: string[];
    clientSecret: string;
  }
}

const root = resolve(import.meta.dirname, '..');
const config = 'build/deploy.wrangler.toml';
const KV_BINDING = 'CONFIDENCE_MATERIALIZATIONS_KV';

export default async function setup(project: TestProject) {
  const clientSecret = process.env.CONFIDENCE_CLIENT_SECRET;
  const encryptionKey = process.env.CONFIDENCE_CLIENT_ENCRYPTION_KEY;
  if (!clientSecret || !encryptionKey) {
    throw new Error('CONFIDENCE_CLIENT_SECRET and CONFIDENCE_CLIENT_ENCRYPTION_KEY must be set');
  }
  const dir = await mkdtemp(join(tmpdir(), 'confidence-e2e-'));
  const cleanups: (() => Promise<unknown>)[] = [() => rm(dir, { recursive: true, force: true })];
  const teardown = async () => {
    for (const cleanup of cleanups.reverse()) await cleanup().catch(() => {});
  };
  try {
    // The deployer as the image runs it, offline: no Cloudflare credentials in its environment.
    const env = { ...process.env };
    delete env.CLOUDFLARE_API_TOKEN;
    delete env.CLOUDFLARE_ACCOUNT_ID;
    await run('node', ['build/deployer.mjs'], {
      ...env,
      NO_DEPLOY: '1',
      ENABLE_STICKY_ASSIGNMENTS: '1',
      DEPLOYER_VERSION: 'e2e',
    });

    // The deployer uploads the log token as a secret, which an offline build doesn't; fetch it.
    const { logToken } = await fetchModule({ clientSecret, encryptionKey, log: () => {} });

    const ingest = await ingestProxy();
    cleanups.push(() => new Promise(r => ingest.server.close(r)));

    const persist = join(dir, 'state');
    const [key, value] = STICKY.kv;
    await run(
      'yarn',
      ['wrangler', 'kv', 'key', 'put', key, value, '--binding', KV_BINDING, '--local'].concat([
        '--persist-to',
        persist,
        '-c',
        config,
      ]),
    );

    const envFile = join(dir, 'worker.env');
    await writeFile(
      envFile,
      [
        `CONFIDENCE_LOG_TOKEN=${logToken}`,
        `RESOLVE_TOKEN_ENCRYPTION_KEY=${randomBytes(16).toString('base64')}`,
        `CONFIDENCE_INGEST_URL=${ingest.url}/v1/flagLogs:write`,
        'FORCE_APPLY=false',
        'LOG_FLUSH_CHECK_MS=200',
        '',
      ].join('\n'),
      { mode: 0o600 },
    );
    // The same build without the KV binding: sticky assignments disabled.
    const noKvConfig = 'build/deploy.no-kv.wrangler.toml';
    await writeFile(join(root, noKvConfig), withoutKv(await readFile(join(root, config), 'utf8')));
    cleanups.push(() => rm(join(root, noKvConfig), { force: true }));

    const [worker, noKvWorker] = await Promise.all([
      startWorker(config, persist, envFile, join(dir, 'worker.log')),
      startWorker(noKvConfig, join(dir, 'state-no-kv'), envFile, join(dir, 'worker-no-kv.log')),
    ]);
    cleanups.push(worker.stop, noKvWorker.stop);
    await Promise.all([worker.up, noKvWorker.up]);

    project.provide('workerUrl', worker.url);
    project.provide('noKvWorkerUrl', noKvWorker.url);
    project.provide('ingestUrl', ingest.url);
    project.provide('workerLogs', [worker.log, noKvWorker.log]);
    project.provide('clientSecret', clientSecret);
  } catch (error) {
    await teardown();
    throw error;
  }
  return teardown;
}

interface Worker {
  url: string;
  log: string;
  /** Settles when the Worker answers; rejects if it exits or doesn't answer in 60 s. */
  up: Promise<void>;
  stop(): Promise<void>;
}

async function startWorker(config: string, persist: string, envFile: string, log: string): Promise<Worker> {
  const [port, inspectorPort] = [await freePort(), await freePort()];
  const child = spawnLogged(
    'yarn',
    ['wrangler', 'dev', '-c', config, '--local', '--ip', '127.0.0.1', '--port', String(port)].concat(
      ['--inspector-port', String(inspectorPort), '--persist-to', persist, '--env-file', envFile],
      ['--show-interactive-dev-session=false'],
    ),
    log,
  );
  const url = `http://127.0.0.1:${port}`;
  const up = waitUntilUp(url, child);
  up.catch(() => {}); // awaited by the caller; don't report it unhandled meanwhile
  return { url, log, up, stop: () => stop(child) };
}

/** The generated config without its [[kv_namespaces]] table. */
function withoutKv(toml: string): string {
  const out = toml.replace(/\n\[\[kv_namespaces\]\]\n(?:[^\n[][^\n]*\n)*/, '\n');
  if (out === toml || out.includes('CONFIDENCE_MATERIALIZATIONS_KV')) throw new Error('no KV binding to remove');
  return out;
}

/**
 * Forwards flag-log uploads to real ingestion and records each answer's status; GET /__statuses
 * lists them.
 */
async function ingestProxy(): Promise<{ server: Server; url: string }> {
  const statuses: number[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/__statuses') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(statuses));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    try {
      const upstream = await fetch(DEFAULT_INGEST_URL, {
        method: 'POST',
        headers: {
          'Content-Type': req.headers['content-type'] ?? 'application/x-protobuf',
          Authorization: req.headers.authorization ?? '',
        },
        body: Buffer.concat(chunks),
      });
      statuses.push(upstream.status);
      res.writeHead(upstream.status).end(Buffer.from(await upstream.arrayBuffer()));
    } catch (error) {
      statuses.push(0);
      res.writeHead(502).end(String(error));
    }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: root,
      stdio: ['ignore', 'inherit', 'inherit'],
      env: { ...env, WRANGLER_SEND_METRICS: 'false' },
    });
    child.on('error', reject);
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`${command} ${args[0]} exited with ${code}`))));
  });
}

function spawnLogged(command: string, args: string[], logFile: string): ChildProcess {
  const log = createWriteStream(logFile);
  const child = spawn(command, args, {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: 'true' },
    detached: true,
  });
  child.stdout!.pipe(log);
  child.stderr!.pipe(log);
  return child;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const exited = new Promise(r => child.once('exit', r));
  process.kill(-child.pid!, 'SIGTERM'); // the whole group: yarn, wrangler and workerd
  await Promise.race([exited, new Promise(r => setTimeout(r, 5_000))]);
  if (child.exitCode === null) process.kill(-child.pid!, 'SIGKILL');
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  await new Promise(r => server.close(r));
  return port;
}

async function waitUntilUp(url: string, worker: ChildProcess): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (worker.exitCode !== null) throw new Error(`wrangler dev exited with ${worker.exitCode}`);
    try {
      if ((await fetch(`${url}/v1/state:etag`)).ok) return;
    } catch {
      // not listening yet
    }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error('wrangler dev did not answer in 60 s');
}
