import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { db, pool } from '../../src/db/client';
import {
  handleLoginThrottlePrune,
  PRUNE_BATCHES,
} from '../../src/jobs/handlers/login-throttle-prune';
import { ACCOUNT_PRUNE_MS, DEVICE_PRUNE_MS } from '../../src/modules/auth/login-throttle';
import { logger } from '../../src/utils/logger';
import { waitForWaiterOn } from './reports-harness';

// Real Postgres, migrations 0018 and 0019 applied (see vitest.realdb.config.ts). P-LT.3, the prune
// job (architecture/design-login-throttling.md R4.9.2, 5.7): age boundaries per table, the outer
// re-check that keeps a row revived mid-prune, and batching past 5,000 rows. The handler prunes
// every eligible row in the database, so these cases rely on the lane holding no other stale
// throttle rows (the other realdb files remove their own). Every key and id is random.

const MESSAGE = { jobType: 'login-throttle-prune', scheduledAt: '2026-12-08T05:00:00Z' };
const ACCOUNT_S = ACCOUNT_PRUNE_MS / 1000;
const DEVICE_S = DEVICE_PRUNE_MS / 1000;
const MARGIN_S = 120;

const keys: string[] = [];
const userIds: string[] = [];
const codeHashes: string[] = [];
// Bulk keys are md5(prefix || i) pairs; remembered by prefix so afterAll can remove leftovers.
const bulkPrefixes: string[] = [];

const hex64 = (): string => randomBytes(32).toString('hex');
const keyList = (values: string[]) =>
  sql.join(
    values.map((v) => sql`${v}`),
    sql`, `,
  );

async function seedThrottle(opts: {
  isDevice: boolean;
  agoS: number;
  failures?: number;
  locked?: boolean;
}): Promise<string> {
  const key = hex64();
  keys.push(key);
  await db.execute(sql`
    INSERT INTO login_throttle (key_hash, is_device, failures, last_failure_at, next_attempt_at, locked_at)
    VALUES (${key}, ${opts.isDevice}::boolean, ${opts.failures ?? 3},
            clock_timestamp() - make_interval(secs => ${opts.agoS}), NULL,
            CASE WHEN ${opts.locked ?? false}::boolean
                 THEN clock_timestamp() - make_interval(secs => ${opts.agoS}) END)`);
  return key;
}

async function seedGrant(newerAgoS: number, olderAgoS: number | null = null): Promise<string> {
  const id = randomUUID();
  userIds.push(id);
  await db.execute(sql`
    INSERT INTO device_trust_grants (user_id, older_at, newer_at)
    VALUES (${id}::uuid,
            CASE WHEN ${olderAgoS}::double precision IS NULL THEN NULL
                 ELSE clock_timestamp() - make_interval(secs => ${olderAgoS ?? 0}) END,
            clock_timestamp() - make_interval(secs => ${newerAgoS}))`);
  return id;
}

/** `expiredAgoS` positive: expired that many seconds ago; negative: expires that far ahead. */
async function seedEnrolment(expiredAgoS: number, used = false): Promise<string> {
  const userId = randomUUID();
  userIds.push(userId);
  await db.execute(sql`
    INSERT INTO users (id, email, display_name, role)
    VALUES (${userId}::uuid, ${`realdb-prune-${userId}@example.test`}, 'Realdb Prune', 'USER')`);
  const codeHash = hex64();
  codeHashes.push(codeHash);
  await db.execute(sql`
    INSERT INTO device_enrolments (code_hash, user_id, issued_by, password_digest, expires_at, used_at)
    VALUES (${codeHash}, ${userId}::uuid, 'self', ${hex64()},
            clock_timestamp() - make_interval(secs => ${expiredAgoS}),
            CASE WHEN ${used}::boolean THEN clock_timestamp() END)`);
  return codeHash;
}

async function exists(table: string, column: string, value: string): Promise<boolean> {
  const { rows } = await db.execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM ${sql.raw(table)} WHERE ${sql.raw(column)}::text = ${value}`,
  );
  return rows[0]!.n === 1;
}

const throttleExists = (k: string) => exists('login_throttle', 'key_hash', k);
const grantExists = (u: string) => exists('device_trust_grants', 'user_id', u);
const enrolmentExists = (c: string) => exists('device_enrolments', 'code_hash', c);

type Deleted = { throttle: number; grants: number; enrolments: number };

/** The `deleted` object from the handler's log line. */
function deletedFrom(info: { mock: { calls: unknown[][] } }): Deleted {
  const call = info.mock.calls.find(
    (c) => (c[0] as { event?: string }).event === 'login_throttle_prune',
  );
  expect(call).toBeDefined();
  expect(call![0]).toMatchObject({ outcome: 'done' });
  return (call![0] as { deleted: Deleted }).deleted;
}

/** Runs the handler and returns the `deleted` object from its log line. */
async function runPrune(): Promise<Deleted> {
  const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
  await handleLoginThrottlePrune(MESSAGE);
  return deletedFrom(info);
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  if (keys.length > 0) {
    await db.execute(sql`DELETE FROM login_throttle WHERE key_hash IN (${keyList(keys)})`);
  }
  for (const prefix of bulkPrefixes) {
    await db.execute(sql`
      DELETE FROM login_throttle
      WHERE key_hash IN (SELECT md5(${prefix} || i::text) || md5(${prefix} || 'x' || i::text)
                         FROM generate_series(1, 20000) AS i)`);
  }
  if (codeHashes.length > 0) {
    await db.execute(
      sql`DELETE FROM device_enrolments WHERE code_hash IN (${keyList(codeHashes)})`,
    );
  }
  if (userIds.length > 0) {
    const ids = sql.join(
      userIds.map((u) => sql`${u}::uuid`),
      sql`, `,
    );
    await db.execute(sql`DELETE FROM device_trust_grants WHERE user_id IN (${ids})`);
    await db.execute(sql`DELETE FROM users WHERE id IN (${ids})`);
  }
  await pool.end();
});

describe('PG 10: login_throttle ages', () => {
  it('deletes an account row past 25 h and keeps one just inside', async () => {
    const past = await seedThrottle({ isDevice: false, agoS: ACCOUNT_S + MARGIN_S });
    const inside = await seedThrottle({ isDevice: false, agoS: ACCOUNT_S - MARGIN_S });
    const old = await seedThrottle({ isDevice: false, agoS: 30 * 86_400 });

    const deleted = await runPrune();

    expect(await throttleExists(past)).toBe(false);
    expect(await throttleExists(old)).toBe(false);
    expect(await throttleExists(inside)).toBe(true);
    expect(deleted.throttle).toBe(2);
  });

  it('deletes a device row past 91 days and keeps one just inside, and one idle for 30 days', async () => {
    const past = await seedThrottle({ isDevice: true, agoS: DEVICE_S + MARGIN_S });
    const inside = await seedThrottle({ isDevice: true, agoS: DEVICE_S - MARGIN_S });
    const thirtyDays = await seedThrottle({ isDevice: true, agoS: 30 * 86_400, failures: 49 });
    const idle26h = await seedThrottle({ isDevice: true, agoS: 26 * 3600 });

    const deleted = await runPrune();

    expect(await throttleExists(past)).toBe(false);
    expect(await throttleExists(inside)).toBe(true);
    expect(await throttleExists(thirtyDays)).toBe(true);
    expect(await throttleExists(idle26h)).toBe(true);
    expect(deleted.throttle).toBe(1);
  });

  it('keeps a locked device bucket (50 failures) until 91 days after its last failure', async () => {
    const lockedAt90d = await seedThrottle({
      isDevice: true,
      agoS: 90 * 86_400,
      failures: 50,
      locked: true,
    });
    const lockedPast = await seedThrottle({
      isDevice: true,
      agoS: DEVICE_S + MARGIN_S,
      failures: 50,
      locked: true,
    });
    const lockedRecent = await seedThrottle({
      isDevice: true,
      agoS: 26 * 3600,
      failures: 50,
      locked: true,
    });

    await runPrune();

    expect(await throttleExists(lockedAt90d)).toBe(true);
    expect(await throttleExists(lockedRecent)).toBe(true);
    // Past 91 days every cookie that failed then has expired (U2), so the lock is moot.
    expect(await throttleExists(lockedPast)).toBe(false);
  });
});

describe('PG 10: device_trust_grants ages', () => {
  it('deletes a grant whose newer slot is past 24 h; keeps one just inside', async () => {
    const past = await seedGrant(24 * 3600 + MARGIN_S);
    const pastBoth = await seedGrant(24 * 3600 + MARGIN_S, 40 * 3600);
    const inside = await seedGrant(24 * 3600 - MARGIN_S);

    const deleted = await runPrune();

    expect(await grantExists(past)).toBe(false);
    expect(await grantExists(pastBoth)).toBe(false);
    expect(await grantExists(inside)).toBe(true);
    expect(deleted.grants).toBe(2);
  });

  it('keeps a row with one slot still inside 24 h, whatever the other slot is', async () => {
    const oneSlot = await seedGrant(3600, 30 * 3600);
    const bothInside = await seedGrant(600, 3600);

    await runPrune();

    expect(await grantExists(oneSlot)).toBe(true);
    expect(await grantExists(bothInside)).toBe(true);
  });
});

describe('PG 10: device_enrolments ages', () => {
  it('deletes an enrolment expired more than a day ago; keeps one just inside, and a live one', async () => {
    const past = await seedEnrolment(86_400 + MARGIN_S);
    const pastUsed = await seedEnrolment(86_400 + MARGIN_S, true);
    const inside = await seedEnrolment(86_400 - MARGIN_S);
    const live = await seedEnrolment(-600);
    const liveUsed = await seedEnrolment(-600, true);

    const deleted = await runPrune();

    expect(await enrolmentExists(past)).toBe(false);
    expect(await enrolmentExists(pastUsed)).toBe(false);
    expect(await enrolmentExists(inside)).toBe(true);
    expect(await enrolmentExists(live)).toBe(true);
    expect(await enrolmentExists(liveUsed)).toBe(true);
    expect(deleted.enrolments).toBe(2);
  });
});

/** Two sessions: A revives a row in an open transaction, B's prune blocks, A commits. */
async function pruneWhileHeld(holdSql: string, params: unknown[]): Promise<Deleted> {
  const a = new Client({ connectionString: process.env.DATABASE_URL });
  await a.connect();
  let prune: Promise<void> | undefined;
  try {
    await a.query('BEGIN');
    await a.query(holdSql, params);
    const { rows } = await a.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
    prune = handleLoginThrottlePrune(MESSAGE);
    prune.catch(() => undefined);
    await waitForWaiterOn(rows[0]!.pid);
    await a.query('COMMIT');
    await prune;
    return deletedFrom(info);
  } finally {
    await a.query('ROLLBACK').catch(() => undefined);
    await a.end().catch(() => undefined);
    await prune?.catch(() => undefined);
  }
}

describe('PG 10: the race (outer re-check)', () => {
  it('keeps a login_throttle row that gets a failure while the prune waits on it', async () => {
    const revived = await seedThrottle({ isDevice: false, agoS: 30 * 86_400 });
    const stale = await seedThrottle({ isDevice: false, agoS: 30 * 86_400 });

    await pruneWhileHeld(
      'UPDATE login_throttle SET failures = failures + 1, last_failure_at = clock_timestamp() WHERE key_hash = $1',
      [revived],
    );

    expect(await throttleExists(revived)).toBe(true);
    expect(await throttleExists(stale)).toBe(false);
  });

  it('keeps a revived device bucket too', async () => {
    const revived = await seedThrottle({ isDevice: true, agoS: DEVICE_S + MARGIN_S, failures: 49 });

    await pruneWhileHeld(
      'UPDATE login_throttle SET failures = failures + 1, last_failure_at = clock_timestamp() WHERE key_hash = $1',
      [revived],
    );

    expect(await throttleExists(revived)).toBe(true);
  });

  it('keeps a grant row that is renewed while the prune waits on it', async () => {
    const renewed = await seedGrant(30 * 3600);
    const stale = await seedGrant(30 * 3600);

    await pruneWhileHeld(
      'UPDATE device_trust_grants SET older_at = newer_at, newer_at = clock_timestamp() WHERE user_id = $1::uuid',
      [renewed],
    );

    expect(await grantExists(renewed)).toBe(true);
    expect(await grantExists(stale)).toBe(false);
  });

  it('keeps an enrolment row whose expiry is moved while the prune waits on it', async () => {
    const moved = await seedEnrolment(3 * 86_400);

    await pruneWhileHeld(
      "UPDATE device_enrolments SET expires_at = clock_timestamp() + interval '10 minutes' WHERE code_hash = $1",
      [moved],
    );

    expect(await enrolmentExists(moved)).toBe(true);
  });

  it('prunes the whole backlog when a row is revived in batch 1 of three, and keeps that row', async () => {
    const prefix = `c1-${randomUUID()}-`;
    bulkPrefixes.push(prefix);
    const seeded = sql`(SELECT md5(${prefix} || i::text) || md5(${prefix} || 'x' || i::text)
                        FROM generate_series(1, 12010) AS i)`;
    await db.execute(sql`
      INSERT INTO login_throttle (key_hash, is_device, failures, last_failure_at)
      SELECT md5(${prefix} || i::text) || md5(${prefix} || 'x' || i::text), false, 1,
             clock_timestamp() - interval '30 days'
      FROM generate_series(1, 12010) AS i`);
    try {
      // Batches are 5,000, 5,000 and 2,010. The pick is a Seq Scan in ctid order, so the first
      // stale row by ctid is in batch 1.
      const revivedKey = (
        await db.execute<{ k: string }>(sql`
          SELECT key_hash AS k FROM login_throttle
          WHERE NOT is_device AND last_failure_at < now() - interval '25 hours'
          ORDER BY ctid LIMIT 1`)
      ).rows[0]!.k;
      const { rows: member } = await db.execute<{ n: number }>(
        sql`SELECT count(*)::int AS n FROM ${seeded} AS s(k) WHERE s.k = ${revivedKey}`,
      );
      expect(member[0]!.n).toBe(1);

      const deleted = await pruneWhileHeld(
        'UPDATE login_throttle SET failures = 2, last_failure_at = clock_timestamp() WHERE key_hash = $1',
        [revivedKey],
      );

      expect(deleted.throttle).toBe(12009);
      const { rows } = await db.execute<{ n: number; failures: number | null }>(sql`
        SELECT count(*)::int AS n, max(failures) AS failures FROM login_throttle
        WHERE key_hash IN (SELECT k FROM ${seeded} AS s(k))`);
      expect(rows[0]!.n).toBe(1);
      expect(rows[0]!.failures).toBe(2);
      expect(await throttleExists(revivedKey)).toBe(true);
    } finally {
      await db.execute(
        sql`DELETE FROM login_throttle WHERE key_hash IN (SELECT k FROM ${seeded} AS s(k))`,
      );
    }
  });
});

type PlanNode = {
  'Node Type': string;
  Operation?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Parent Relationship'?: string;
  Plans?: PlanNode[];
};

describe('PG 10: the plan', () => {
  it('drives the throttle DELETE by the primary key, with no sequential scan', async () => {
    const prefix = `plan-${randomUUID()}-`;
    bulkPrefixes.push(prefix);
    // Not eligible (1 h old), so a failed cleanup can't skew another test's counts.
    await db.execute(sql`
      INSERT INTO login_throttle (key_hash, is_device, failures, last_failure_at)
      SELECT md5(${prefix} || i::text) || md5(${prefix} || 'x' || i::text), false, 1,
             clock_timestamp() - interval '1 hour'
      FROM generate_series(1, 12000) AS i`);
    try {
      await db.execute(sql`ANALYZE login_throttle`);
      const { rows } = await db.execute<{ 'QUERY PLAN': unknown }>(
        sql`EXPLAIN (FORMAT JSON) ${PRUNE_BATCHES.throttle()}`,
      );
      const raw = rows[0]!['QUERY PLAN'];
      const root = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>;
      const nodes: PlanNode[] = [];
      let modify: PlanNode | undefined;
      const find = (n: PlanNode): void => {
        if (n['Node Type'] === 'ModifyTable' && n.Operation === 'Delete') modify = n;
        (n.Plans ?? []).forEach(find);
      };
      find(root[0]!.Plan);
      expect(modify).toBeDefined();
      // The key array is an InitPlan or SubPlan child of the DELETE's scan; skip it.
      const walk = (n: PlanNode): void => {
        nodes.push(n);
        for (const c of n.Plans ?? []) {
          if (c['Parent Relationship'] === 'InitPlan' || c['Parent Relationship'] === 'SubPlan')
            continue;
          walk(c);
        }
      };
      walk(modify!);
      expect(nodes.map((n) => n['Node Type']).filter((t) => t === 'Seq Scan')).toEqual([]);
      expect(nodes.some((n) => n['Index Name'] === 'login_throttle_pkey')).toBe(true);
    } finally {
      await db.execute(sql`
        DELETE FROM login_throttle
        WHERE key_hash IN (SELECT md5(${prefix} || i::text) || md5(${prefix} || 'x' || i::text)
                           FROM generate_series(1, 12000) AS i)`);
    }
  });
});

describe('PG 10: batching', () => {
  it('deletes more than 5,000 eligible rows across batches, in every table', async () => {
    const prefix = `bulk-${randomUUID()}-`;
    bulkPrefixes.push(prefix);
    await db.execute(sql`
      INSERT INTO login_throttle (key_hash, is_device, failures, last_failure_at)
      SELECT md5(${prefix} || i::text) || md5(${prefix} || 'x' || i::text), false, 1,
             clock_timestamp() - interval '30 days'
      FROM generate_series(1, 12000) AS i`);
    const gids = (
      await db.execute<{ id: string }>(sql`
        INSERT INTO device_trust_grants (user_id, older_at, newer_at)
        SELECT gen_random_uuid(), NULL, clock_timestamp() - interval '3 days'
        FROM generate_series(1, 5001) RETURNING user_id::text AS id`)
    ).rows.map((r) => r.id);
    userIds.push(...gids);
    const kept = await seedThrottle({ isDevice: false, agoS: 3600 });

    const deleted = await runPrune();

    // The batch count is the handler's own; the totals prove every batch ran.
    expect(deleted.throttle).toBe(12000);
    expect(deleted.grants).toBe(5001);
    const { rows } = await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM login_throttle
      WHERE key_hash IN (SELECT md5(${prefix} || i::text) || md5(${prefix} || 'x' || i::text)
                         FROM generate_series(1, 12000) AS i)`);
    expect(rows[0]!.n).toBe(0);
    expect(await throttleExists(kept)).toBe(true);
  });

  it('is a no-op when nothing is eligible', async () => {
    const fresh = await seedThrottle({ isDevice: false, agoS: 60 });

    const deleted = await runPrune();

    expect(deleted).toEqual({ throttle: 0, grants: 0, enrolments: 0 });
    expect(await throttleExists(fresh)).toBe(true);
  });
});
