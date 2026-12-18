import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import express from 'express';
import supertest from 'supertest';
import { Client, Pool } from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { config } from '../../src/config/index';
import { db, pool, POOL_MAX } from '../../src/db/client';
import { refreshTokens } from '../../src/db/schema/auth';
import { users } from '../../src/db/schema/users';
import { errorHandler } from '../../src/middleware/error-handler';
import { createRefreshToken, rotateRefreshToken } from '../../src/modules/auth/auth.service';
import { ServiceUnavailableError } from '../../src/utils/errors';
import { runDetached, settleDetached } from '../../src/utils/detached';
import { logger } from '../../src/utils/logger';
import { dbUnavailableReason } from '../../src/utils/pg-error';

// RD-14, RD-16, RD-17 and RD-18. Real Postgres, migrations applied (see vitest.realdb.config.ts).
// They run against the app's own pool with its production timeouts, on purpose: the point is that
// the settings in db/client.ts reach the server and that the errors they produce map correctly.

const SESSION_LOCK_CLASS = 7_331_002;
// Not a key any production code takes.
const TEST_LOCK_KEY = 9_900_017;
const createdUserIds: string[] = [];
const holders: Client[] = [];

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function makeUser(): Promise<string> {
  const [user] = await db
    .insert(users)
    .values({ email: `rd14-${randomUUID()}@example.test`, displayName: 'RD14 User' })
    .returning({ id: users.id });
  if (!user) throw new Error('user insert returned no row');
  createdUserIds.push(user.id);
  return user.id;
}

/** A connection outside the app pool, so it carries none of the app's timeouts. */
async function rawClient(): Promise<Client> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  holders.push(client);
  return client;
}

async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    clearTimeout(timer);
  }
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const holder of holders.splice(0)) await holder.end().catch(() => undefined);
  if (createdUserIds.length > 0) {
    await db.delete(users).where(inArray(users.id, createdUserIds.splice(0)));
  }
});

afterAll(async () => {
  // rotateRefreshToken writes throttle and grant rows with no foreign key to users.
  await db.execute(sql`DELETE FROM login_throttle`);
  await db.execute(sql`DELETE FROM device_trust_grants`);
  await pool.end();
});

describe('RD-14: a wait on the session lock ends in a 503 instead of hanging', () => {
  it('rotateRefreshToken rejects with ServiceUnavailableError after the lock timeout and rotates nothing', async () => {
    const userId = await makeUser();
    const { rawToken } = await createRefreshToken(userId, db);
    const holder = await rawClient();
    await holder.query('SELECT pg_advisory_lock($1::int, hashtext($2::uuid::text))', [
      SESSION_LOCK_CLASS,
      userId,
    ]);

    const started = Date.now();
    const outcome = await within(
      rotateRefreshToken(rawToken).then(
        () => undefined,
        (err: unknown) => err,
      ),
      15_000,
      'rotateRefreshToken behind a held session lock',
    );
    const elapsed = Date.now() - started;

    expect(outcome).toBeInstanceOf(ServiceUnavailableError);
    expect((outcome as ServiceUnavailableError).statusCode).toBe(503);
    expect(elapsed).toBeGreaterThanOrEqual(config.database.lockTimeoutMs - 1_000);
    expect(elapsed).toBeLessThan(config.database.lockTimeoutMs + 4_000);
    const [row] = await db
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, sha256(rawToken)));
    expect(row?.revokedAt).toBeNull();
  });
});

describe('RD-16: the pool settings reach the server', () => {
  const SHOW = sql`select current_setting('lock_timeout') as lock,
    current_setting('statement_timeout') as statement,
    current_setting('idle_in_transaction_session_timeout') as idle,
    current_setting('application_name') as app`;
  const EXPECTED = { lock: '5s', statement: '15s', idle: '1min', app: 'the-drop-api' };

  it('are in force on a plain query', async () => {
    expect(config.database).toMatchObject({
      lockTimeoutMs: 5_000,
      statementTimeoutMs: 15_000,
      idleInTransactionTimeoutMs: 60_000,
    });
    const { rows } = await db.execute(SHOW);
    expect(rows[0]).toEqual(EXPECTED);
  });

  it('are the pool options db/client.ts sets', () => {
    expect((pool as unknown as { options: Record<string, unknown> }).options).toMatchObject({
      max: POOL_MAX,
      idleTimeoutMillis: 10_000,
      connectionTimeoutMillis: config.database.poolAcquireTimeoutMs,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10_000,
    });
    expect(config.database.poolAcquireTimeoutMs).toBe(5_000);
  });

  it('are in force inside db.transaction, and SET LOCAL reverts at its end', async () => {
    const inside = await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout = '60s'`);
      const { rows } = await tx.execute(SHOW);
      return rows[0];
    });
    expect(inside).toEqual({ ...EXPECTED, statement: '1min' });
    const { rows } = await db.execute(SHOW);
    expect(rows[0]).toEqual(EXPECTED);
  });
});

describe('RD-17: database timeouts become a 503, and the pool cannot be held forever', () => {
  const UNAVAILABLE = {
    error: { code: 'SERVICE_UNAVAILABLE', message: 'Service temporarily unavailable' },
  };

  function makeApp(): express.Express {
    const app = express();
    const route =
      (fn: () => Promise<unknown>): express.RequestHandler =>
      (_req, res, next) => {
        fn().then(
          () => res.status(200).json({ ok: true }),
          (err: unknown) => next(err),
        );
      };
    app.get(
      '/lock-wait',
      route(() =>
        db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL lock_timeout = '200ms'`);
          await tx.execute(sql`select pg_advisory_xact_lock(${TEST_LOCK_KEY}::bigint)`);
        }),
      ),
    );
    app.get(
      '/slow-statement',
      route(() =>
        db.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL statement_timeout = '200ms'`);
          await tx.execute(sql`select pg_sleep(2)`);
        }),
      ),
    );
    app.get(
      '/pool-execute',
      route(() => db.execute(sql`select 1`)),
    );
    app.get(
      '/pool-transaction',
      route(() => db.transaction((tx) => tx.execute(sql`select 1`))),
    );
    app.use(errorHandler);
    return app;
  }

  it('answers a lock wait and a slow statement with the fixed 503 body', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const holder = await rawClient();
    await holder.query('select pg_advisory_lock($1::bigint)', [TEST_LOCK_KEY]);
    const app = makeApp();

    const lock = await within(supertest(app).get('/lock-wait'), 8_000, 'lock wait route');
    const slow = await within(supertest(app).get('/slow-statement'), 8_000, 'slow statement route');

    for (const res of [lock, slow]) {
      expect(res.status).toBe(503);
      expect(res.body).toEqual(UNAVAILABLE);
    }
    const reasons = warn.mock.calls
      .map(([fields]) => fields as { event?: string; reason?: string })
      .filter((fields) => fields.event === 'db_unavailable')
      .map((fields) => fields.reason);
    expect(reasons).toEqual(['lock_timeout', 'statement_timeout']);
  });

  it('answers an exhausted pool with a 503 on both the query and the transaction path, and frees a detached task', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const app = makeApp();
    const held = await Promise.all(Array.from({ length: POOL_MAX }, () => pool.connect()));
    try {
      runDetached('rd17-detached', () => db.execute(sql`select 1`));
      const [viaExecute, viaTransaction] = await within(
        Promise.all([
          supertest(app).get('/pool-execute'),
          supertest(app).get('/pool-transaction'),
          settleDetached(),
        ]),
        8_000,
        'requests against an exhausted pool',
      );

      for (const res of [viaExecute, viaTransaction]) {
        expect(res.status).toBe(503);
        expect(res.body).toEqual(UNAVAILABLE);
      }
      const poolWarns = warn.mock.calls
        .map(([fields]) => fields as { event?: string; reason?: string; pool?: unknown })
        .filter((fields) => fields.event === 'db_unavailable');
      expect(poolWarns).toHaveLength(2);
      expect(poolWarns.every((fields) => fields.reason === 'pool_timeout')).toBe(true);
      expect(poolWarns[0]!.pool).toMatchObject({ total: POOL_MAX, idle: 0 });
    } finally {
      for (const client of held) client.release();
    }
    const { rows } = await db.execute<{ ok: number }>(sql`select 1 as ok`);
    expect(rows[0]?.ok).toBe(1);
  });

  it('treats a server that accepts the connection and never answers as a pool timeout, on both the query and the connect path', async () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    const hung = new Pool({
      connectionString: `postgres://u:p@127.0.0.1:${port}/db`,
      max: 1,
      connectionTimeoutMillis: 300,
    });
    try {
      const app = express();
      app.get('/hung-query', (_req, res, next) => {
        hung.query('select 1').then(() => res.json({ ok: true }), next);
      });
      app.use(errorHandler);

      const viaQuery = await hung.query('select 1').then(
        () => undefined,
        (err: unknown) => err,
      );
      const viaConnect = await hung.connect().then(
        (client) => {
          client.release();
          return undefined;
        },
        (err: unknown) => err,
      );
      const res = await within(supertest(app).get('/hung-query'), 5_000, 'hung server route');

      for (const err of [viaQuery, viaConnect]) {
        expect(err).toBeInstanceOf(Error);
        expect(dbUnavailableReason(err)).toBe('pool_timeout');
      }
      expect((viaQuery as Error).message).toBe('Connection terminated due to connection timeout');
      expect(res.status).toBe(503);
      expect(res.body).toEqual(UNAVAILABLE);
    } finally {
      await hung.end().catch(() => undefined);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

interface Rd18Result {
  poolRecovered?: boolean;
  clientErrorLogged?: boolean;
  transactionRejected?: boolean;
  transactionCode?: string;
  failed?: boolean;
}

/** Runs one RD-18 scenario in its own Node process and returns its exit code and result line. */
function runRd18(scenario: string): Promise<{ code: number | null; result?: Rd18Result }> {
  const apiRoot = path.resolve(__dirname, '../..');
  return new Promise((resolve, reject) => {
    const child = execFile(
      process.execPath,
      ['--import', 'tsx', path.join(__dirname, 'rd18-child.ts'), scenario],
      { cwd: apiRoot, env: process.env, timeout: 25_000, killSignal: 'SIGKILL' },
      (error, stdout) => {
        const line = stdout.split('\n').find((l) => l.startsWith('RD18_RESULT '));
        const result = line
          ? (JSON.parse(line.slice('RD18_RESULT '.length)) as Rd18Result)
          : undefined;
        const code = child.exitCode ?? (error ? 1 : 0);
        if (error && child.killed)
          reject(new Error(`RD-18 ${scenario} child timed out and was killed`));
        else resolve({ code, result });
      },
    );
  });
}

describe('RD-18: a server-side connection termination does not take the process down', () => {
  it('RD-18a an idle pool connection terminated by the server is dropped and the next query works', async () => {
    const { code, result } = await runRd18('idle');
    expect(code).toBe(0);
    expect(result).toMatchObject({ poolRecovered: true, clientErrorLogged: true });
  });

  it('RD-18b idle_in_transaction_session_timeout inside db.transaction rejects the transaction and the pool recovers', async () => {
    const { code, result } = await runRd18('idle-in-transaction');
    expect(code).toBe(0);
    expect(result).toMatchObject({
      poolRecovered: true,
      clientErrorLogged: true,
      transactionRejected: true,
    });
  });

  it('RD-18c a backend terminated while a db.transaction statement runs rejects the transaction and the pool recovers', async () => {
    const { code, result } = await runRd18('terminated-mid-transaction');
    expect(code).toBe(0);
    expect(result).toMatchObject({
      poolRecovered: true,
      clientErrorLogged: true,
      transactionRejected: true,
    });
  });
});
