import fs from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// db/client.ts builds a Pool at import (lazy, no connection). The config and logger are replaced so
// the test chooses "deployed" and sees what the Pool was handed.
const poolCtor = vi.hoisted(() => vi.fn());

vi.mock('pg', () => ({
  Pool: class {
    constructor(opts: unknown) {
      poolCtor(opts);
    }
    on(): void {}
  },
}));
vi.mock('../../../src/utils/logger', () => ({ logger: { warn: vi.fn() } }));

const BUNDLE = fs.readFileSync(join(__dirname, '../../../certs/rds-global-bundle.pem'), 'utf8');

// The pool's own settings; none may leak into the config the migrator shares.
const POOL_ONLY_KEYS = [
  'lock_timeout',
  'statement_timeout',
  'idle_in_transaction_session_timeout',
  'application_name',
  'options',
  'query_timeout',
  'max',
  'idleTimeoutMillis',
  'connectionTimeoutMillis',
];

function mockConfig(deployed: boolean) {
  vi.doMock('../../../src/config/index', () => ({
    config: {
      deployed,
      database: {
        url: 'postgresql://u:p@db.example:5432/thedrop',
        lockTimeoutMs: 5_000,
        statementTimeoutMs: 15_000,
        idleInTransactionTimeoutMs: 60_000,
        poolAcquireTimeoutMs: 5_000,
      },
    },
  }));
}

beforeEach(() => {
  vi.resetModules();
  poolCtor.mockClear();
});

afterEach(() => {
  vi.doUnmock('../../../src/config/index');
});

describe('pgConnectionConfig', () => {
  it('when deployed, verifies the server against the pinned bundle', async () => {
    mockConfig(true);
    const { pgConnectionConfig } = await import('../../../src/db/client');
    expect(pgConnectionConfig.ssl).toEqual({ ca: BUNDLE, rejectUnauthorized: true });
  });

  it('when not deployed, has no ssl option', async () => {
    mockConfig(false);
    const { pgConnectionConfig } = await import('../../../src/db/client');
    expect('ssl' in pgConnectionConfig).toBe(false);
  });

  it.each([true, false])('carries only identity and transport (deployed=%s)', async (deployed) => {
    mockConfig(deployed);
    const { pgConnectionConfig } = await import('../../../src/db/client');
    const keys = Object.keys(pgConnectionConfig);
    for (const reserved of POOL_ONLY_KEYS) expect(keys).not.toContain(reserved);
    expect(keys.filter((k) => k !== 'ssl').sort()).toEqual(
      ['connectionString', 'keepAlive', 'keepAliveInitialDelayMillis'].sort(),
    );
  });

  it('is what the pool is built from, with the pool settings on top', async () => {
    mockConfig(true);
    const { pgConnectionConfig } = await import('../../../src/db/client');
    expect(poolCtor).toHaveBeenCalledTimes(1);
    expect(poolCtor.mock.calls[0]![0]).toMatchObject({
      ...pgConnectionConfig,
      max: 10,
      lock_timeout: 5_000,
      statement_timeout: 15_000,
      idle_in_transaction_session_timeout: 60_000,
      connectionTimeoutMillis: 5_000,
      application_name: 'the-drop-api',
    });
  });

  it('fails the import when deployed and the bundle is missing', async () => {
    mockConfig(true);
    const real = fs.readFileSync;
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((
      p: unknown,
      ...rest: unknown[]
    ) => {
      if (String(p).endsWith('rds-global-bundle.pem')) throw new Error('ENOENT: fixture');
      return (real as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.readFileSync);
    try {
      await expect(import('../../../src/db/client')).rejects.toThrow('ENOENT');
    } finally {
      spy.mockRestore();
    }
  });
});
