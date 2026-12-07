// Playwright webServer entry for the API. Recreates the e2e database, applies migrations, seeds
// genres, then runs the API with relaxed rate limits and DEV_LOG_RESET_LINKS on. The API's log goes
// to .run/api.log, which the password-reset test reads for the reset link.
//
// Needs E2E_DATABASE_URL (a throwaway database) and JWT_SECRET.

import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const e2eDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(e2eDir, '../..');
const apiDir = path.join(repoRoot, 'apps/api');
const runDir = path.join(e2eDir, '.run');

// Local Postgres installs and the dev database. CI's service container listens on 5432.
const BLOCKED_PORTS = new Set(['5432', '5433', '5434']);

function fail(message) {
  console.error(`[e2e api] ${message}`);
  process.exit(1);
}

/** Same rules as apps/api/tests/realdb/guard.ts: never point the suite at a database someone uses. */
function resolveDatabase(raw) {
  if (!raw) fail('E2E_DATABASE_URL is not set. Point it at a throwaway Postgres database.');
  let url;
  try {
    url = new URL(raw);
  } catch {
    fail('E2E_DATABASE_URL is not a valid URL.'); // never echo it: it carries a password
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    fail('E2E_DATABASE_URL must use the postgres:// or postgresql:// scheme.');
  }
  const port = url.port || '5432';
  const name = decodeURIComponent(url.pathname.replace(/^\//, ''));
  if (BLOCKED_PORTS.has(port) && process.env.CI !== 'true') {
    fail(`refusing port ${port}: it is reserved for local Postgres installs and the dev database.`);
  }
  if (!/^[a-z0-9_]+$/.test(name) || !name.includes('test')) {
    fail(
      `refusing database "${name}": use lowercase letters, digits and _, with "test" in the name.`,
    );
  }
  return { url, name };
}

/** Drops and recreates the database, so every run starts from an empty schema. */
async function recreateDatabase({ url, name }) {
  const admin = new URL(url);
  admin.pathname = '/postgres';
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  try {
    await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    await client.query(`CREATE DATABASE "${name}"`);
  } finally {
    await client.end();
  }
}

function runNpm(script, env) {
  const result = spawnSync(`npm run ${script} -w apps/api`, {
    cwd: repoRoot,
    env,
    shell: true,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    fail(`npm run ${script} failed (exit ${result.status}).`);
  }
}

const database = resolveDatabase(process.env.E2E_DATABASE_URL);
if (!process.env.JWT_SECRET) fail('JWT_SECRET is not set (the API needs 32+ characters).');

const env = {
  ...process.env,
  NODE_ENV: 'development',
  PORT: '3000',
  DATABASE_URL: process.env.E2E_DATABASE_URL,
  FRONTEND_URL: 'http://localhost:5173',
  DEV_LOG_RESET_LINKS: 'true',
  DEV_EXPOSE_ERROR_DETAILS: 'false',
  LOG_PRETTY: 'false',
  // A developer's apps/api/.env must not leak real API keys into the run.
  DOTENV_CONFIG_PATH: path.join(runDir, 'no-dotenv'),
};
for (const key of [
  'SSM_PARAM_PREFIX',
  'SQS_QUEUE_URL',
  'GOOGLE_CLIENT_ID',
  'TICKETMASTER_API_KEY',
]) {
  delete env[key];
}

rmSync(runDir, { recursive: true, force: true });
mkdirSync(runDir, { recursive: true });

await recreateDatabase(database);
runNpm('db:migrate', env);
runNpm('db:seed:genres', env);

const log = createWriteStream(path.join(runDir, 'api.log'));
const api = spawn(
  process.execPath,
  [
    '--require',
    path.join(e2eDir, 'scripts/relax-rate-limits.cjs'),
    '--import',
    'tsx',
    'src/server.ts',
  ],
  { cwd: apiDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
);
api.stdout.pipe(log);
api.stderr.on('data', (chunk) => {
  log.write(chunk);
  process.stderr.write(chunk);
});
api.on('exit', (code, signal) => {
  log.end();
  process.exit(code ?? (signal ? 1 : 0));
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => api.kill(signal));
}
