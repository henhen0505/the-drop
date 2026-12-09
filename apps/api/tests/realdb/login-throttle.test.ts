import { randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { Client } from 'pg';
import { db, pool } from '../../src/db/client';
import { users } from '../../src/db/schema/users';
import { emailSchema } from '../../src/modules/auth/auth.validation';
import { loginUser, registerUser } from '../../src/modules/auth/auth.service';
import { accountKey, delaySeconds, DEVICE_LOCK_AT } from '../../src/modules/auth/login-throttle';
import {
  claimBucket,
  readRejection,
  refundAccount,
  spendDeviceTrustGrant,
} from '../../src/modules/auth/login-throttle-store';

// Real Postgres, migration 0018 applied (see vitest.realdb.config.ts). The throttle store's SQL:
// atomic claims, the backoff series, the account-only 24 h reset, the device lock, the refund, the
// clock, and the rolling grant budget (architecture/design-login-throttling.md rev 4, PG 1-9, 11-14,
// 16). Every key and user id is random, so cases don't see each other's rows.

const createdKeys: string[] = [];
const createdUserIds: string[] = [];

const newKey = (): string => {
  const key = randomBytes(32).toString('hex');
  createdKeys.push(key);
  return key;
};

interface Seed {
  key: string;
  isDevice?: boolean;
  failures: number;
  /** Seconds before now that the last failure happened. */
  lastFailureAgoS?: number;
  /** Seconds from now (negative: in the past) that the wait ends; omitted: no wait. */
  nextInS?: number;
  locked?: boolean;
}

async function seed(s: Seed): Promise<void> {
  await db.execute(sql`
    INSERT INTO login_throttle (key_hash, is_device, failures, last_failure_at, next_attempt_at, locked_at)
    VALUES (
      ${s.key},
      ${s.isDevice ?? false}::boolean,
      ${s.failures},
      clock_timestamp() - make_interval(secs => ${s.lastFailureAgoS ?? 0}),
      CASE WHEN ${s.nextInS ?? null}::double precision IS NULL THEN NULL
           ELSE clock_timestamp() + make_interval(secs => ${s.nextInS ?? 0}) END,
      CASE WHEN ${s.locked ?? false}::boolean THEN clock_timestamp() ELSE NULL END
    )`);
}

interface Row {
  failures: number;
  is_device: boolean;
  locked: boolean;
  next_is_null: boolean;
  wait_s: number | null;
  idle_s: number;
}

async function rowOf(key: string): Promise<Row | undefined> {
  const { rows } = await db.execute<Row>(sql`
    SELECT failures, is_device, locked_at IS NOT NULL AS locked,
           next_attempt_at IS NULL AS next_is_null,
           extract(epoch FROM next_attempt_at - last_failure_at)::float8 AS wait_s,
           extract(epoch FROM clock_timestamp() - last_failure_at)::float8 AS idle_s
    FROM login_throttle WHERE key_hash = ${key}`);
  return rows[0];
}

const claim = (key: string, isDevice = false) => claimBucket(key, isDevice);
const allowed = (results: Array<number | null>) => results.filter((r) => r !== null).length;

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (createdKeys.length > 0) {
    await db.execute(
      sql`DELETE FROM login_throttle WHERE key_hash IN (${sql.join(
        createdKeys.map((k) => sql`${k}`),
        sql`, `,
      )})`,
    );
  }
  if (createdUserIds.length > 0) {
    await db.execute(
      sql`DELETE FROM device_trust_grants WHERE user_id IN (${sql.join(
        createdUserIds.map((u) => sql`${u}::uuid`),
        sql`, `,
      )})`,
    );
    await db.delete(users).where(inArray(users.id, createdUserIds));
  }
  await pool.end();
});

describe('PG 1: the free phase, then the first wait', () => {
  it('5 claims leave no wait; the 6th sets 30 s; the 7th is rejected', async () => {
    const key = newKey();
    const failures: Array<number | null> = [];
    for (let i = 1; i <= 5; i++) failures.push(await claim(key));
    expect(failures).toEqual([1, 2, 3, 4, 5]);
    // NULL, not a timestamp: a clock value written in the free phase could reject a claim that
    // started earlier.
    expect((await rowOf(key))?.next_is_null).toBe(true);

    expect(await claim(key)).toBe(6);
    const row = await rowOf(key);
    expect(row?.failures).toBe(6);
    expect(row?.wait_s).toBe(30);

    expect(await claim(key)).toBeNull();
    expect((await rowOf(key))?.failures).toBe(6);
  });
});

describe('PG 2: a burst on a fresh key', () => {
  it('lets through exactly 6 of 50 parallel claims, five times over', async () => {
    for (let round = 0; round < 5; round++) {
      const key = newKey();
      const results = await Promise.all(Array.from({ length: 50 }, () => claim(key)));
      expect(allowed(results)).toBe(6);
      expect((await rowOf(key))?.failures).toBe(6);
    }
  });
});

describe('PG 3: a burst on a key in backoff', () => {
  it('lets none of 50 through and writes no new row version', async () => {
    const key = newKey();
    await seed({ key, failures: 6, nextInS: 600 });
    const xmin = async () =>
      (
        await db.execute<{ x: string }>(
          sql`SELECT xmin::text AS x FROM login_throttle WHERE key_hash = ${key}`,
        )
      ).rows[0]?.x;
    const before = await xmin();
    const results = await Promise.all(Array.from({ length: 50 }, () => claim(key)));
    expect(allowed(results)).toBe(0);
    expect(await xmin()).toBe(before);
    expect((await rowOf(key))?.failures).toBe(6);
  });
});

describe('PG 4: claims racing refunds', () => {
  it('keeps failures = claims allowed - refunds that landed, and never sets a wait', async () => {
    for (let round = 0; round < 3; round++) {
      const key = newKey();
      await seed({ key, failures: 0 });
      const claims = Array.from({ length: 5 }, () => claim(key));
      const refunds = Array.from({ length: 5 }, () => refundAccount(key));
      const [claimed, refunded] = await Promise.all([Promise.all(claims), Promise.all(refunds)]);
      const row = await rowOf(key);
      expect(row?.failures).toBe(allowed(claimed) - refunded.filter(Boolean).length);
      expect(row?.next_is_null).toBe(true);
    }
  });
});

describe('PG 5: the 24 h reset is for account buckets only', () => {
  it('an account row idle for 25 h restarts at 1', async () => {
    const key = newKey();
    await seed({ key, failures: 40, lastFailureAgoS: 25 * 3600, nextInS: -24 * 3600 });
    expect(await claim(key)).toBe(1);
    const row = await rowOf(key);
    expect(row?.failures).toBe(1);
    expect(row?.next_is_null).toBe(true);
  });

  it('a device row idle for 25 h, and one idle for 30 days, keep counting to the lock at 50', async () => {
    const idle25h = newKey();
    await seed({
      key: idle25h,
      isDevice: true,
      failures: 10,
      lastFailureAgoS: 25 * 3600,
      nextInS: -24 * 3600,
    });
    expect(await claim(idle25h, true)).toBe(11);

    const idle30d = newKey();
    await seed({
      key: idle30d,
      isDevice: true,
      failures: 48,
      lastFailureAgoS: 30 * 86_400,
      nextInS: -29 * 86_400,
    });
    expect(await claim(idle30d, true)).toBe(49);
    // 49 failures put the wait in the future, so the 50th has to wait it out.
    await db.execute(
      sql`UPDATE login_throttle SET next_attempt_at = NULL WHERE key_hash = ${idle30d}`,
    );
    expect(await claim(idle30d, true)).toBe(50);
    expect((await rowOf(idle30d))?.locked).toBe(true);
  });
});

describe('PG 6: no overflow at a huge failure count', () => {
  it('failures = 5000 waits exactly 60 minutes, with no 22003', async () => {
    const key = newKey();
    await seed({ key, failures: 5000 });
    expect(await claim(key)).toBe(5001);
    expect((await rowOf(key))?.wait_s).toBe(3600);
  });
});

describe('PG 7: the SQL wait is delaySeconds', () => {
  it('matches for n = 1..20', async () => {
    for (let n = 1; n <= 20; n++) {
      const key = newKey();
      await seed({ key, failures: n - 1 });
      expect(await claim(key)).toBe(n);
      const row = await rowOf(key);
      expect(row?.wait_s ?? 0).toBe(delaySeconds(n));
    }
  });
});

describe('PG 8: the refund', () => {
  it('clears the wait only when failures - 1 <= 5', async () => {
    const key = newKey();
    await seed({ key, failures: 7, nextInS: 600 });
    expect(await refundAccount(key)).toBe(true);
    let row = await rowOf(key);
    expect(row?.failures).toBe(6);
    expect(row?.next_is_null).toBe(false);
    expect(await refundAccount(key)).toBe(true);
    row = await rowOf(key);
    expect(row?.failures).toBe(5);
    expect(row?.next_is_null).toBe(true);
  });

  it('never goes below zero and ignores an unknown key', async () => {
    const key = newKey();
    await seed({ key, failures: 0 });
    expect(await refundAccount(key)).toBe(false);
    expect((await rowOf(key))?.failures).toBe(0);
    expect(await refundAccount(newKey())).toBe(false);
  });
});

describe('PG 9: only device buckets lock', () => {
  it('the 50th device claim sets locked_at, the 51st is rejected, and the read says locked', async () => {
    const key = newKey();
    await seed({ key, isDevice: true, failures: DEVICE_LOCK_AT - 2 });
    expect(await claim(key, true)).toBe(DEVICE_LOCK_AT - 1);
    expect((await rowOf(key))?.locked).toBe(false);
    // 49 failures put the next wait in the future; clear it so the 50th is the one that locks.
    await db.execute(sql`UPDATE login_throttle SET next_attempt_at = NULL WHERE key_hash = ${key}`);
    expect(await claim(key, true)).toBe(DEVICE_LOCK_AT);
    expect((await rowOf(key))?.locked).toBe(true);
    // The wait that comes with failure 50 would reject the next claim anyway; clear it, so only
    // the lock can.
    await db.execute(sql`UPDATE login_throttle SET next_attempt_at = NULL WHERE key_hash = ${key}`);
    expect(await claim(key, true)).toBeNull();
    expect((await readRejection(key)).locked).toBe(true);
  });

  it('an account row never locks, and the CHECK refuses a lock on one', async () => {
    const key = newKey();
    await seed({ key, failures: 60, nextInS: -1 });
    expect(await claim(key)).toBe(61);
    expect((await rowOf(key))?.locked).toBe(false);
    await expect(
      db.execute(sql`UPDATE login_throttle SET locked_at = now() WHERE key_hash = ${key}`),
    ).rejects.toThrow();
  });

  it('is_device is set from the claim on a new row', async () => {
    const device = newKey();
    expect(await claim(device, true)).toBe(1);
    expect((await rowOf(device))?.is_device).toBe(true);
    const account = newKey();
    expect(await claim(account, false)).toBe(1);
    expect((await rowOf(account))?.is_device).toBe(false);
  });

  it('readRejection reports the remaining wait of an unlocked bucket, and 1 for an unknown key', async () => {
    const key = newKey();
    await seed({ key, failures: 6, nextInS: 120 });
    const { locked, retryAfterSeconds } = await readRejection(key);
    expect(locked).toBe(false);
    expect(retryAfterSeconds).toBeGreaterThan(110);
    expect(retryAfterSeconds).toBeLessThanOrEqual(120);
    expect(await readRejection(newKey())).toEqual({ locked: false, retryAfterSeconds: 1 });
  });
});

describe('PG 11: every spelling of an email is one account key', () => {
  it('keys the parsed value, and the key matches the stored users.email after a register', async () => {
    const base = `pg11-${randomUUID()}@Example.TEST`;
    const variants = [`  ${base} `, base.toLowerCase(), `${base.toLowerCase()}	`];
    const keys = variants.map((v) => accountKey(emailSchema.parse(v)));
    expect(new Set(keys).size).toBe(1);

    const parsed = emailSchema.parse(variants[0] as string);
    const registered = await registerUser({
      email: parsed,
      password: 'correct horse 1',
      displayName: 'PG11',
    });
    createdUserIds.push(registered.user.id);
    const [stored] = await db
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, registered.user.id));
    expect(accountKey(stored?.email as string)).toBe(keys[0]);
  });
});

describe('PG 12: no foreign keys, and the constraints exist', () => {
  it('neither table references another, and a bucket for an unknown email is fine', async () => {
    const { rows } = await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM pg_constraint
      WHERE contype = 'f' AND conrelid IN ('login_throttle'::regclass, 'device_trust_grants'::regclass)`);
    expect(rows[0]?.n).toBe(0);
    const { rows: checks } = await db.execute<{ conname: string }>(sql`
      SELECT conname FROM pg_constraint
      WHERE contype = 'c' AND conrelid IN ('login_throttle'::regclass, 'device_trust_grants'::regclass)
      ORDER BY conname`);
    expect(checks.map((c) => c.conname)).toEqual([
      'device_trust_grants_order',
      'login_throttle_failures_nonneg',
      'login_throttle_key_hash_hex',
      'login_throttle_lock_device_only',
    ]);
    const userId = randomUUID();
    createdUserIds.push(userId);
    expect(await spendDeviceTrustGrant(userId)).toBe(true);
    expect(await claim(newKey())).toBe(1);
  });

  it('refuses a key that is not 64 lower-case hex', async () => {
    await expect(claimBucket('not-hex', false)).rejects.toThrow();
  });
});

describe('PG 13: the clock', () => {
  it('a claim inside a transaction opened 2 s earlier still stamps the time it ran', async () => {
    const key = newKey();
    await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT now()`);
      await new Promise((resolve) => setTimeout(resolve, 2000));
      // The store always runs on the pool; route its one statement onto this transaction.
      vi.spyOn(db, 'execute').mockImplementation(((q: never) => tx.execute(q)) as never);
      try {
        expect(await claimBucket(key, false)).toBe(1);
      } finally {
        vi.restoreAllMocks();
      }
      const { rows } = await tx.execute<{ drift_ms: number }>(sql`
        SELECT abs(extract(epoch FROM clock_timestamp() - last_failure_at) * 1000)::float8 AS drift_ms
        FROM login_throttle WHERE key_hash = ${key}`);
      expect(rows[0]?.drift_ms).toBeLessThan(100);
    });
  });
});

describe('PG 14: no row lock is held across bcrypt', () => {
  it('while a login waits in bcrypt, another session can lock its bucket row', async () => {
    const password = 'correct horse 14';
    const email = `pg14-${randomUUID()}@example.test`;
    const [row] = await db
      .insert(users)
      .values({ email, displayName: 'PG14', passwordHash: await bcrypt.hash(password, 4) })
      .returning({ id: users.id });
    createdUserIds.push(row?.id as string);
    const key = accountKey(email);
    createdKeys.push(key);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inCompare!: () => void;
    const reached = new Promise<void>((resolve) => {
      inCompare = resolve;
    });
    const realCompare = bcrypt.compare.bind(bcrypt);
    vi.spyOn(bcrypt, 'compare').mockImplementation((async (
      ...args: Parameters<typeof bcrypt.compare>
    ) => {
      inCompare();
      await gate;
      return realCompare(...args);
    }) as never);

    const login = loginUser({ email, password });
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await reached;
      await other.query("SET lock_timeout = '200ms'");
      // The claim has committed (the row exists) and holds no lock: a second session can take it.
      const locked = await other.query(
        'SELECT failures FROM login_throttle WHERE key_hash = $1 FOR UPDATE',
        [key],
      );
      expect(locked.rows).toHaveLength(1);
    } finally {
      await other.end();
      release();
      await login.catch(() => undefined);
    }
  });
});

describe('PG 16: the rolling mint budget', () => {
  const newUser = (): string => {
    const id = randomUUID();
    createdUserIds.push(id);
    return id;
  };

  it('5 parallel grants on a fresh user give exactly 2', async () => {
    // Many rounds: a statement that read its clock first can take the row lock second.
    for (let round = 0; round < 25; round++) {
      const results = await Promise.all(
        (() => {
          const id = newUser();
          return Array.from({ length: 5 }, () => spendDeviceTrustGrant(id));
        })(),
      );
      expect(results.filter(Boolean)).toHaveLength(2);
    }
  });

  it('is a rolling window: older_at 25 h ago allows one, then refuses; 23 h refuses', async () => {
    const old = newUser();
    await db.execute(sql`
      INSERT INTO device_trust_grants (user_id, older_at, newer_at)
      VALUES (${old}::uuid, now() - interval '25 hours', now() - interval '1 hour')`);
    expect(await spendDeviceTrustGrant(old)).toBe(true);
    expect(await spendDeviceTrustGrant(old)).toBe(false);

    const recent = newUser();
    await db.execute(sql`
      INSERT INTO device_trust_grants (user_id, older_at, newer_at)
      VALUES (${recent}::uuid, now() - interval '23 hours', now() - interval '1 hour')`);
    expect(await spendDeviceTrustGrant(recent)).toBe(false);
  });

  it('a user with one old grant gets a second, then a third is refused', async () => {
    const id = newUser();
    expect(await spendDeviceTrustGrant(id)).toBe(true);
    expect(await spendDeviceTrustGrant(id)).toBe(true);
    expect(await spendDeviceTrustGrant(id)).toBe(false);
  });
});
