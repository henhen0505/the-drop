import { createHash, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { inArray, sql } from 'drizzle-orm';
import { Client } from 'pg';
import supertest from 'supertest';
import { createApp } from '../../src/app';
import { db, pool } from '../../src/db/client';
import { passwordResetTokens } from '../../src/db/schema/auth';
import { users } from '../../src/db/schema/users';
import {
  createRefreshToken,
  loginUser,
  resetPassword,
  rotateRefreshToken,
} from '../../src/modules/auth/auth.service';
import { presentedDeviceCookies } from '../../src/modules/auth/device-cookie';
import { accountKey, deviceKey } from '../../src/modules/auth/login-throttle';
import { LoginThrottledError } from '../../src/utils/errors';
import { logger } from '../../src/utils/logger';

// Real Postgres, migration 0018 applied (see vitest.realdb.config.ts), real bcrypt (cost 4 for
// fixtures). The throttle through the service and the HTTP stack (architecture/design-login-
// throttling.md rev 4, PG 15), and the two pool traps (PG 18 login, PG 19 refresh): N = pool max
// concurrent requests, each holding a connection while it waits for the per-user session lock S, must
// still all finish once S frees. A throttle statement run inside an S transaction would need a second
// connection and hang the API. A mutant that does that hangs this lane, so run those filtered to one case.

const SESSION_LOCK_CLASS = 7_331_002; // session-lock.ts keeps it private
const PASSWORD = 'correct horse 15';
const WRONG = 'wrong password 15';

const createdUserIds: string[] = [];
// Device buckets are keyed by a cookie's nonce: every cookie the tests receive is noted, so afterAll can drop its row.
const deviceKeys: string[] = [];

function noteDeviceCookie(value: string): void {
  const [, kid, nonce] = value.split('.');
  if (kid && nonce) deviceKeys.push(deviceKey(nonce, kid));
}

interface TestUser {
  id: string;
  email: string;
}

async function makeUser(label = 'svc'): Promise<TestUser> {
  const email = `realdb-${label}-${randomUUID()}@example.test`;
  const [row] = await db
    .insert(users)
    .values({ email, displayName: 'Realdb Throttle', passwordHash: await bcrypt.hash(PASSWORD, 4) })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert returned no row');
  createdUserIds.push(row.id);
  return { id: row.id, email };
}

interface ThrottleRow {
  failures: number;
  is_device: boolean;
  locked: boolean;
}

async function rowsFor(email: string): Promise<ThrottleRow[]> {
  const { rows } = await db.execute<ThrottleRow>(
    sql`SELECT failures, is_device, locked_at IS NOT NULL AS locked FROM login_throttle WHERE key_hash = ${accountKey(email)}`,
  );
  return rows;
}

/** Every device bucket row, by key. The nonce is not recoverable, so the test reads them all by is_device. */
async function deviceRowCount(): Promise<number> {
  const { rows } = await db.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM login_throttle WHERE is_device`,
  );
  return rows[0]?.n ?? 0;
}

async function seedBackoff(email: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO login_throttle (key_hash, is_device, failures, last_failure_at, next_attempt_at)
    VALUES (${accountKey(email)}, false, 8, clock_timestamp(), clock_timestamp() + interval '10 minutes')
    ON CONFLICT (key_hash) DO UPDATE SET failures = 8, next_attempt_at = clock_timestamp() + interval '10 minutes'`);
}

/** The `name=value` pairs of the dt_* cookies a response set. */
function deviceCookiesOf(res: { headers: Record<string, unknown> }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of ([] as string[]).concat((res.headers['set-cookie'] as string[]) ?? [])) {
    const [pair, ...attrs] = line.split('; ');
    if (!pair?.startsWith('dt_')) continue;
    if (attrs.some((a) => a === 'Max-Age=0')) continue;
    const eq = pair.indexOf('=');
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
    noteDeviceCookie(pair.slice(eq + 1));
  }
  return out;
}

const cookieHeader = (...jars: Array<Record<string, string>>) =>
  jars.flatMap((j) => Object.entries(j).map(([k, v]) => `${k}=${v}`)).join('; ');

const loginHttp = (
  app: ReturnType<typeof createApp>,
  email: string,
  password: string,
  cookie = '',
) => supertest(app).post('/api/v1/auth/login').set('Cookie', cookie).send({ email, password });

afterAll(async () => {
  if (deviceKeys.length > 0) {
    const keys = sql.join(
      deviceKeys.map((k) => sql`${k}`),
      sql`, `,
    );
    await db.execute(sql`DELETE FROM login_throttle WHERE key_hash IN (${keys})`);
  }
  if (createdUserIds.length > 0) {
    const ids = sql.join(
      createdUserIds.map((u) => sql`${u}::uuid`),
      sql`, `,
    );
    await db.execute(sql`DELETE FROM device_trust_grants WHERE user_id IN (${ids})`);
    const { rows } = await db.execute<{ email: string }>(
      sql`SELECT email FROM users WHERE id IN (${ids})`,
    );
    for (const { email } of rows) {
      await db.execute(sql`DELETE FROM login_throttle WHERE key_hash = ${accountKey(email)}`);
    }
    await db.delete(users).where(inArray(users.id, createdUserIds));
  }
  await pool.end();
});

describe('PG 15: the throttle through the service and HTTP', () => {
  it('5 wrong passwords then a 6th are 401s, the 7th is a 429 with Retry-After near 30', async () => {
    const app = createApp();
    const user = await makeUser();

    for (let i = 0; i < 6; i++) {
      expect((await loginHttp(app, user.email, WRONG)).status).toBe(401);
    }
    const res = await loginHttp(app, user.email, PASSWORD);

    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.body.error.details).toMatchObject({ scope: 'account' });
    const retryAfter = Number(res.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(24);
    expect(retryAfter).toBeLessThanOrEqual(30);
    expect(res.body.error.details.retryAfterSeconds).toBe(retryAfter);
    // Even the right password is refused in backoff, so 200-vs-429 is no password oracle.
    expect(res.headers['set-cookie']).toBeUndefined();
    // The account bucket is an account row: is_device false, and it counted the 6 allowed attempts.
    expect(await rowsFor(user.email)).toEqual([{ failures: 6, is_device: false, locked: false }]);
  });

  it('a throttled unknown email gets the same 429 shape as a real one', async () => {
    const app = createApp();
    const real = await makeUser();
    const ghost = `realdb-ghost-${randomUUID()}@example.test`;
    for (const email of [real.email, ghost]) {
      for (let i = 0; i < 6; i++) await loginHttp(app, email, WRONG);
    }
    const [a, b] = [await loginHttp(app, real.email, WRONG), await loginHttp(app, ghost, WRONG)];
    expect(a.status).toBe(429);
    expect(b.status).toBe(429);
    expect(a.body.error.message).toBe(b.body.error.message);
    expect(Object.keys(a.headers).sort()).toEqual(Object.keys(b.headers).sort());
    await db.execute(sql`DELETE FROM login_throttle WHERE key_hash = ${accountKey(ghost)}`);
  });

  it('an untrusted success refunds its claim and issues a device cookie; the cookie then works through a backoff', async () => {
    const app = createApp();
    const user = await makeUser();

    const first = await loginHttp(app, user.email, PASSWORD);
    expect(first.status).toBe(200);
    const cookies = deviceCookiesOf(first);
    expect(Object.keys(cookies)).toHaveLength(1);
    // Claimed, then refunded: the account bucket is back to 0, and it is an account row.
    expect(await rowsFor(user.email)).toEqual([{ failures: 0, is_device: false, locked: false }]);

    // An attacker without the cookie walks the account bucket into backoff.
    for (let i = 0; i < 6; i++) await loginHttp(app, user.email, WRONG);
    expect((await loginHttp(app, user.email, PASSWORD)).status).toBe(429);

    // The trusted browser still gets in, on its own device bucket.
    const before = await deviceRowCount();
    const trusted = await loginHttp(app, user.email, PASSWORD, cookieHeader(cookies));
    expect(trusted.status).toBe(200);
    expect(await deviceRowCount()).toBe(before + 1);
    const { rows } = await db.execute<{
      failures: number;
      is_device: boolean;
      locked: boolean;
    }>(sql`
      SELECT failures, is_device, locked_at IS NOT NULL AS locked FROM login_throttle
      WHERE is_device ORDER BY last_failure_at DESC LIMIT 1`);
    expect(rows[0]).toEqual({ failures: 1, is_device: true, locked: false });
    // The account bucket was not touched by it.
    expect((await rowsFor(user.email))[0]?.failures).toBe(6);
    // A success gives that browser a fresh nonce.
    expect(deviceCookiesOf(trusted)).not.toEqual(cookies);
  });

  it('two users on one cookie jar both keep their trust', async () => {
    const app = createApp();
    const [a, b] = [await makeUser('a'), await makeUser('b')];
    const jarA = deviceCookiesOf(await loginHttp(app, a.email, PASSWORD));
    const jarB = deviceCookiesOf(await loginHttp(app, b.email, PASSWORD));
    expect(Object.keys(jarA)[0]).not.toBe(Object.keys(jarB)[0]);
    await seedBackoff(a.email);
    await seedBackoff(b.email);
    const both = cookieHeader(jarA, jarB);

    expect((await loginHttp(app, a.email, PASSWORD, both)).status).toBe(200);
    expect((await loginHttp(app, b.email, PASSWORD, both)).status).toBe(200);
    // Without their cookies, both are throttled.
    expect((await loginHttp(app, a.email, PASSWORD)).status).toBe(429);
    expect((await loginHttp(app, b.email, PASSWORD)).status).toBe(429);
  });

  it('a reset issues a valid cookie bound to the new password and kills the old one', async () => {
    const user = await makeUser('reset');
    const first = await loginUser({ email: user.email, password: PASSWORD });
    noteDeviceCookie(first.device.set!.value);
    const oldJar = presentedDeviceCookies({ [first.device.set!.name]: first.device.set!.value });

    const rawToken = randomBytes(32).toString('hex');
    await db.insert(passwordResetTokens).values({
      userId: user.id,
      tokenHash: createHash('sha256').update(rawToken).digest('hex'),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    const { device } = await resetPassword(rawToken, 'a brand new password 15', oldJar);
    expect(device.set).not.toBeNull();
    noteDeviceCookie(device.set!.value);
    expect(device.set?.name).toBe(first.device.set?.name);
    const newJar = presentedDeviceCookies({ [device.set!.name]: device.set!.value });

    await seedBackoff(user.email);
    // The old cookie is bound to the old hash, so it is just an untrusted client: throttled.
    await expect(
      loginUser({ email: user.email, password: 'a brand new password 15' }, oldJar),
    ).rejects.toBeInstanceOf(LoginThrottledError);
    // The new one works, through the backoff.
    const ok = await loginUser({ email: user.email, password: 'a brand new password 15' }, newJar);
    expect(ok.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    noteDeviceCookie(ok.device.set!.value);
  });
});

// ---------------------------------------------------------------- the pool traps

const POOL_MAX = (pool as unknown as { options: { max?: number } }).options.max ?? 10;

/** A dedicated connection that holds every user's session lock S until released. */
async function holdSessionLocks(
  userIds: string[],
): Promise<{ release: () => Promise<void>; watcher: Client }> {
  const url = process.env.DATABASE_URL;
  const holder = new Client({ connectionString: url });
  const watcher = new Client({ connectionString: url });
  await holder.connect();
  await watcher.connect();
  for (const id of userIds) {
    await holder.query('SELECT pg_advisory_lock($1::int, hashtext($2::uuid::text))', [
      SESSION_LOCK_CLASS,
      id,
    ]);
  }
  return {
    watcher,
    release: async () => {
      await holder.end(); // session-level locks go with the connection
      await watcher.end();
    },
  };
}

async function waitForWaiters(watcher: Client, n: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const { rows } = await watcher.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE l.locktype = 'advisory' AND l.classid = $1 AND l.objsubid = 2 AND NOT l.granted
         AND a.datname = current_database()`,
      [SESSION_LOCK_CLASS],
    );
    if ((rows[0]?.n ?? 0) >= n) return;
    if (Date.now() > deadline) throw new Error(`only ${rows[0]?.n} of ${n} session-lock waiters`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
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

describe('PG 18: pool trap, login', () => {
  it('N = pool max correct-password logins, all waiting on S, all finish once S frees, with failures back at 0', async () => {
    const batch = await Promise.all(
      Array.from({ length: POOL_MAX }, (_, i) => makeUser(`pool-login-${i}`)),
    );
    const gate = await holdSessionLocks(batch.map((u) => u.id));
    let logins: Promise<unknown[]> | undefined;
    let releasedAt = 0;
    // A refund that ran inside S would wait 2 s for a connection, time out and log refund_failed (the
    // 2 s limit turns the pool hang into a stall, so the batch still finishes).
    const warn = vi.spyOn(logger, 'warn');
    try {
      logins = Promise.all(batch.map((u) => loginUser({ email: u.email, password: PASSWORD })));
      logins.catch(() => undefined);
      await waitForWaiters(gate.watcher, POOL_MAX);
    } finally {
      releasedAt = Date.now();
      await gate.release();
    }
    try {
      const results = (await within(
        logins as Promise<unknown[]>,
        10_000,
        'the saturated logins',
      )) as Array<{ refreshToken: string }>;
      // The stall a refund inside S would cause is at least 2 s (its afterCommit limit); this takes
      // well under 300 ms. The warn check below can't see a stall whose catch is silent.
      expect(Date.now() - releasedAt).toBeLessThan(1000);

      const outcomes = warn.mock.calls.map((c) => (c[0] as { outcome?: string }).outcome);
      expect(outcomes).not.toContain('refund_failed');

      expect(results).toHaveLength(POOL_MAX);
      for (const r of results) expect(r.refreshToken).toMatch(/^[0-9a-f]{128}$/);
      for (const u of batch) {
        expect(await rowsFor(u.email)).toEqual([{ failures: 0, is_device: false, locked: false }]);
      }
    } finally {
      warn.mockRestore();
    }
  });
});

describe('PG 19: pool trap, refresh', () => {
  it('N = pool max rotations, all waiting on S, all finish once S frees, each with a cookie and a grant row', async () => {
    const batch = await Promise.all(
      Array.from({ length: POOL_MAX }, (_, i) => makeUser(`pool-refresh-${i}`)),
    );
    const tokens = await Promise.all(batch.map((u) => createRefreshToken(u.id, db)));
    const gate = await holdSessionLocks(batch.map((u) => u.id));
    let rotations: Promise<unknown[]> | undefined;
    try {
      rotations = Promise.all(tokens.map((t) => rotateRefreshToken(t.rawToken)));
      rotations.catch(() => undefined);
      await waitForWaiters(gate.watcher, POOL_MAX);
    } finally {
      await gate.release();
    }
    const results = (await within(
      rotations as Promise<unknown[]>,
      10_000,
      'the saturated rotations',
    )) as Array<{
      device: { set: { name: string } | null };
    }>;

    expect(results).toHaveLength(POOL_MAX);
    for (const r of results) expect(r.device.set?.name).toMatch(/^dt_[0-9a-f]{16}$/);
    const ids = sql.join(
      batch.map((u) => sql`${u.id}::uuid`),
      sql`, `,
    );
    const { rows } = await db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM device_trust_grants WHERE user_id IN (${ids})`,
    );
    expect(rows[0]?.n).toBe(POOL_MAX);
  });
});
