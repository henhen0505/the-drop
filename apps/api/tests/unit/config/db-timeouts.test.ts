import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Keep a local apps/api/.env from filling in values behind the test's back.
vi.mock('dotenv/config', () => ({}));

let savedEnv: NodeJS.ProcessEnv;

const URL_OK = 'postgresql://u:secret-pw@127.0.0.1:1/db';

beforeEach(() => {
  savedEnv = { ...process.env };
  vi.resetModules();
  process.env.NODE_ENV = 'test';
  process.env.DATABASE_URL = URL_OK;
  for (const name of [
    'DB_LOCK_TIMEOUT_MS',
    'DB_STATEMENT_TIMEOUT_MS',
    'DB_IDLE_IN_TRANSACTION_TIMEOUT_MS',
    'DB_POOL_ACQUIRE_TIMEOUT_MS',
  ]) {
    delete process.env[name];
  }
});

afterEach(() => {
  process.env = savedEnv;
});

const load = () => import('../../../src/config/index');

async function bootError(): Promise<string> {
  try {
    await load();
  } catch (err) {
    return (err as Error).message;
  }
  return 'BOOT SUCCEEDED';
}

describe('DB timeout settings', () => {
  it('defaults to lock 5 s, statement 15 s, idle-in-transaction 60 s, acquire 5 s', async () => {
    const { config } = await load();
    expect(config.database).toMatchObject({
      lockTimeoutMs: 5_000,
      statementTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
      poolAcquireTimeoutMs: 5_000,
    });
  });

  it('reads overrides from the environment', async () => {
    process.env.DB_LOCK_TIMEOUT_MS = '4000';
    process.env.DB_STATEMENT_TIMEOUT_MS = '30000';
    process.env.DB_IDLE_IN_TRANSACTION_TIMEOUT_MS = '120000';
    process.env.DB_POOL_ACQUIRE_TIMEOUT_MS = '2500';
    const { config } = await load();
    expect(config.database).toMatchObject({
      lockTimeoutMs: 4_000,
      statementTimeoutMs: 30_000,
      idleInTransactionTimeoutMs: 120_000,
      poolAcquireTimeoutMs: 2_500,
    });
  });

  it.each([
    ['DB_LOCK_TIMEOUT_MS', '0'],
    ['DB_LOCK_TIMEOUT_MS', '3999'],
    ['DB_LOCK_TIMEOUT_MS', '60001'],
    ['DB_LOCK_TIMEOUT_MS', '5000.5'],
    ['DB_LOCK_TIMEOUT_MS', '5s'],
    ['DB_STATEMENT_TIMEOUT_MS', '0'],
    ['DB_STATEMENT_TIMEOUT_MS', '4999'],
    ['DB_STATEMENT_TIMEOUT_MS', '600001'],
    ['DB_IDLE_IN_TRANSACTION_TIMEOUT_MS', '0'],
    ['DB_IDLE_IN_TRANSACTION_TIMEOUT_MS', '9999'],
    ['DB_IDLE_IN_TRANSACTION_TIMEOUT_MS', '3600001'],
    ['DB_POOL_ACQUIRE_TIMEOUT_MS', '0'],
    ['DB_POOL_ACQUIRE_TIMEOUT_MS', '999'],
    ['DB_POOL_ACQUIRE_TIMEOUT_MS', '60001'],
  ])('refuses %s=%s', async (name, value) => {
    process.env[name] = value;
    const message = await bootError();
    expect(message).toContain(`${name}:`);
  });

  it('refuses a statement timeout under the lock timeout plus 1 s, and says why', async () => {
    process.env.DB_LOCK_TIMEOUT_MS = '10000';
    process.env.DB_STATEMENT_TIMEOUT_MS = '10999';
    const message = await bootError();
    expect(message).toContain('DB_STATEMENT_TIMEOUT_MS must be at least DB_LOCK_TIMEOUT_MS + 1000');
    expect(message).toContain('lock timeout');
  });

  it('accepts a statement timeout of exactly the lock timeout plus 1 s', async () => {
    process.env.DB_LOCK_TIMEOUT_MS = '10000';
    process.env.DB_STATEMENT_TIMEOUT_MS = '11000';
    expect((await load()).config.database.statementTimeoutMs).toBe(11_000);
  });

  it('messages name the variable and never print the value', async () => {
    process.env.DB_LOCK_TIMEOUT_MS = '7777777';
    expect(await bootError()).not.toContain('7777777');
  });
});

describe('DATABASE_URL query parameters that would override the pool settings', () => {
  it.each([
    'lock_timeout=0',
    'statement_timeout=0',
    'idle_in_transaction_session_timeout=0',
    'application_name=x',
    'options=-c%20lock_timeout%3D0',
    'LOCK_TIMEOUT=0',
    'query_timeout=1',
  ])('refuses ?%s without printing the URL', async (query) => {
    process.env.DATABASE_URL = `${URL_OK}?sslmode=require&${query}`;
    const message = await bootError();
    expect(message).toContain('DATABASE_URL must not set the');
    expect(message).not.toContain('secret-pw');
  });

  it('accepts unrelated query parameters', async () => {
    process.env.DATABASE_URL = `${URL_OK}?sslmode=require`;
    expect((await load()).config.database.url).toContain('sslmode=require');
  });
});
