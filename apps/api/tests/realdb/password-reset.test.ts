import { createHash, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import supertest from 'supertest';
import { eq, inArray, sql } from 'drizzle-orm';
import { createApp } from '../../src/app';
import { db, pool } from '../../src/db/client';
import { passwordResetTokens, refreshTokens } from '../../src/db/schema/auth';
import { users } from '../../src/db/schema/users';
import {
  createRefreshToken,
  logoutSession,
  resetPassword,
} from '../../src/modules/auth/auth.service';
import { acquireUserSessionLock } from '../../src/modules/auth/session-lock';
import { settleDetached } from '../../src/utils/detached';
import { ValidationError } from '../../src/utils/errors';
import { logger } from '../../src/utils/logger';
import { pgErrorCode } from '../../src/utils/pg-error';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). Mocks can't prove that the
// conditional UPDATE lets only one of two concurrent redeems through, or that the consume, the
// password write and the session revoke commit or roll back together.

const INVALID = 'Invalid or expired reset token';
const OLD_PASSWORD = 'old-password-1';
const NEW_PASSWORD = 'new-password-1';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Session advisory lock the test holds to park a redeem inside its users UPDATE. Not the dedup key.
const HOLD_KEY = 7_331_906;

const createdUserIds: string[] = [];

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function makeUser({ googleId }: { googleId?: string } = {}): Promise<string> {
  // Cost 4 keeps setup fast; resetPassword writes its own cost-12 hash. A Google row has none.
  const passwordHash = googleId ? null : await bcrypt.hash(OLD_PASSWORD, 4);
  const [user] = await db
    .insert(users)
    .values({
      email: `realdb-${randomUUID()}@example.test`,
      displayName: 'Realdb User',
      passwordHash,
      googleId: googleId ?? null,
    })
    .returning({ id: users.id });
  if (!user) throw new Error('user insert returned no row');
  createdUserIds.push(user.id);
  return user.id;
}

async function makeResetToken(
  userId: string,
  { expiresAt, usedAt }: { expiresAt?: Date; usedAt?: Date } = {},
): Promise<string> {
  const rawToken = randomBytes(32).toString('hex');
  await db.insert(passwordResetTokens).values({
    userId,
    tokenHash: sha256(rawToken),
    expiresAt: expiresAt ?? new Date(Date.now() + 60 * 60 * 1000),
    usedAt: usedAt ?? null,
  });
  return rawToken;
}

async function passwordHashOf(userId: string): Promise<string> {
  const [row] = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId));
  if (!row?.passwordHash) throw new Error('user has no password hash');
  return row.passwordHash;
}

async function passwordHashOrNull(userId: string): Promise<string | null> {
  const [row] = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId));
  if (!row) throw new Error('user vanished');
  return row.passwordHash;
}

async function resetRowsOf(userId: string) {
  return db
    .select()
    .from(passwordResetTokens)
    .where(eq(passwordResetTokens.userId, userId))
    .orderBy(passwordResetTokens.id);
}

async function resetRow(rawToken: string) {
  const [row] = await db
    .select()
    .from(passwordResetTokens)
    .where(eq(passwordResetTokens.tokenHash, sha256(rawToken)));
  if (!row) throw new Error('reset token vanished');
  return row;
}

async function tokensOf(userId: string) {
  return db
    .select()
    .from(refreshTokens)
    .where(eq(refreshTokens.userId, userId))
    .orderBy(refreshTokens.id);
}

/** Resolves to 'ok' or to the thrown error, so a race can be awaited without a rejection. */
function outcome(promise: Promise<void>): Promise<'ok' | unknown> {
  return promise.then(
    () => 'ok' as const,
    (err: unknown) => err,
  );
}

/**
 * Polls (bounded at 5 s) until a backend is blocked by the one on connection `pid`, and returns its
 * pid. Returns undefined if `settled` resolves first: the call we were waiting on never blocked.
 */
async function waiterOn(pid: number, settled?: Promise<unknown>): Promise<number | undefined> {
  let done = false;
  void settled?.then(() => {
    done = true;
  });
  const deadline = Date.now() + 5000;
  for (;;) {
    const { rows } = await pool.query<{ pid: number }>(
      'SELECT pid FROM pg_stat_activity ' +
        'WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))',
      [pid],
    );
    if (rows[0]) return rows[0].pid;
    if (done) return undefined;
    if (Date.now() > deadline) throw new Error(`nothing ever blocked on backend ${pid}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * Runs `body` (PL/pgSQL) in a BEFORE UPDATE row trigger on `table`, for one user's rows only, while
 * `run` executes. `userId` comes from gen_random_uuid() in Postgres, and DDL can't take bind
 * parameters, so its shape is checked before inlining. `run` must leave no transaction waiting on
 * the trigger: DROP TRIGGER needs the table to itself.
 */
async function withUpdateTrigger(
  table: 'users' | 'refresh_tokens',
  userId: string,
  body: string,
  run: () => Promise<void>,
): Promise<void> {
  expect(userId).toMatch(UUID_RE);
  const name = `realdb_reset_${table}_trigger`;
  const column = table === 'users' ? 'id' : 'user_id';
  await db.execute(
    sql.raw(`
    CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger AS $fn$
    BEGIN
      ${body}
      RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql
  `),
  );
  await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${name} ON ${table}`));
  await db.execute(
    sql.raw(`
    CREATE TRIGGER ${name}
      BEFORE UPDATE ON ${table}
      FOR EACH ROW WHEN (NEW.${column} = '${userId}')
      EXECUTE FUNCTION ${name}()
  `),
  );
  try {
    await run();
  } finally {
    await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${name} ON ${table}`));
    await db.execute(sql.raw(`DROP FUNCTION IF EXISTS ${name}()`));
  }
}

const RAISE = `RAISE EXCEPTION 'realdb injected failure' USING ERRCODE = 'P0001';`;

const noop = () => undefined;

/** A raw transaction on its own connection, with a lock_timeout hang guard. */
async function openTx() {
  const client = await pool.connect();
  let done = false;
  const finish = async (statement: 'COMMIT' | 'ROLLBACK') => {
    if (done) return;
    done = true;
    try {
      await client.query(statement);
    } catch (err) {
      await client.query('ROLLBACK').catch(noop);
      throw err;
    } finally {
      client.release(true);
    }
  };
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '8s'"); // hang guard
    const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    return {
      client,
      pid: rows[0]!.pid,
      commit: () => finish('COMMIT'),
      abandon: () => finish('ROLLBACK').catch(noop),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(noop);
    client.release(true);
    throw err;
  }
}

/** The service's consume, run by hand on a raw transaction. */
const CONSUME_SQL =
  'UPDATE password_reset_tokens SET used_at = now() ' +
  'WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now() RETURNING user_id';

afterEach(async () => {
  if (createdUserIds.length > 0) {
    // refresh_tokens and password_reset_tokens cascade with the user.
    await db.delete(users).where(inArray(users.id, createdUserIds.splice(0)));
  }
});

afterAll(async () => {
  await pool.end();
});

describe('resetPassword against real Postgres', () => {
  it('lets one of two overlapping redeems win; the loser waits for its commit, then gets the invalid-token error (RD-1, forced overlap)', async () => {
    const userId = await makeUser();
    const rawToken = await makeResetToken(userId);

    // Park redeem A inside its users UPDATE (after its consume and bcrypt), then start redeem B, so
    // B's consume runs while A's is uncommitted.
    const holder = await pool.connect();
    let first: 'ok' | unknown;
    let second: 'ok' | unknown;
    let secondWaited: number | undefined;
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [HOLD_KEY]);
      const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      const holderPid = rows[0]!.pid;

      await withUpdateTrigger(
        'users',
        userId,
        `PERFORM pg_advisory_xact_lock(${HOLD_KEY});`,
        async () => {
          const a = outcome(resetPassword(rawToken, 'winner-password'));
          let b: Promise<unknown> | undefined;
          let held = true;
          try {
            const aPid = await waiterOn(holderPid, a);
            expect(aPid, 'redeem A never reached its users UPDATE').toBeDefined();
            b = outcome(resetPassword(rawToken, 'loser-password'));
            secondWaited = await waiterOn(aPid!, b);
            await holder.query('SELECT pg_advisory_unlock($1)', [HOLD_KEY]);
            held = false;
            [first, second] = await Promise.all([a, b]);
          } finally {
            if (held) await holder.query('SELECT pg_advisory_unlock($1)', [HOLD_KEY]);
            await Promise.all([a, b]);
          }
        },
      );
    } finally {
      // Destroy rather than return the connection, so no session lock can leak into the pool.
      holder.release(true);
    }

    // Precondition: B really did queue behind A's uncommitted consume.
    expect(secondWaited, 'redeem B never blocked on redeem A').toBeDefined();
    expect(first).toBe('ok');
    expect(second).toBeInstanceOf(ValidationError);
    expect((second as ValidationError).message).toBe(INVALID);

    const hash = await passwordHashOf(userId);
    expect(await bcrypt.compare('winner-password', hash)).toBe(true);
    expect(await bcrypt.compare('loser-password', hash)).toBe(false);
    expect((await resetRow(rawToken)).usedAt).not.toBeNull();
  });

  it('keeps that to one winner across ten concurrent redeems, and the stored password is the winner’s (RD-1)', async () => {
    const userId = await makeUser();
    const rawToken = await makeResetToken(userId);

    // Ten transactions at once: the pool's default max, so every redeem holds its own connection.
    const outcomes = await Promise.all(
      Array.from({ length: 10 }, (_, i) => outcome(resetPassword(rawToken, `contender-${i}`))),
    );

    const winners = outcomes.flatMap((o, i) => (o === 'ok' ? [i] : []));
    expect(winners).toHaveLength(1);
    const losers = outcomes.filter((o) => o !== 'ok');
    expect(losers).toHaveLength(9);
    for (const o of losers) {
      expect(o).toBeInstanceOf(ValidationError);
      expect((o as ValidationError).message).toBe(INVALID);
    }
    const rows = await resetRowsOf(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.usedAt).not.toBeNull();
    const hash = await passwordHashOf(userId);
    expect(await bcrypt.compare(`contender-${winners[0]}`, hash)).toBe(true);
  });

  it('rejects an expired token with the invalid-token error and changes nothing (RD-2)', async () => {
    const userId = await makeUser();
    await createRefreshToken(userId, db);
    const rawToken = await makeResetToken(userId, { expiresAt: new Date(Date.now() - 1000) });
    const hashBefore = await passwordHashOf(userId);
    const sessionsBefore = await tokensOf(userId);
    const resetRowsBefore = await resetRowsOf(userId);

    const err = await resetPassword(rawToken, NEW_PASSWORD).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).message).toBe(INVALID);
    expect(await passwordHashOf(userId)).toBe(hashBefore);
    expect(await tokensOf(userId)).toEqual(sessionsBefore);
    expect(await resetRowsOf(userId)).toEqual(resetRowsBefore);
  });

  it('rejects a used token, and an unknown one, with the same error and changes nothing (RD-2)', async () => {
    const userId = await makeUser();
    await createRefreshToken(userId, db);
    const rawToken = await makeResetToken(userId, { usedAt: new Date(Date.now() - 60_000) });
    const hashBefore = await passwordHashOf(userId);
    const sessionsBefore = await tokensOf(userId);
    const resetRowsBefore = await resetRowsOf(userId);

    for (const token of [rawToken, `unknown-${randomUUID()}`]) {
      const err = await resetPassword(token, NEW_PASSWORD).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).message).toBe(INVALID);
    }

    expect(await passwordHashOf(userId)).toBe(hashBefore);
    expect(await tokensOf(userId)).toEqual(sessionsBefore);
    expect(await resetRowsOf(userId)).toEqual(resetRowsBefore);
  });

  it('rolls the consume back when the password write fails, so the token stays redeemable (RD-3)', async () => {
    const userId = await makeUser();
    await createRefreshToken(userId, db);
    const rawToken = await makeResetToken(userId);
    const hashBefore = await passwordHashOf(userId);
    const sessionsBefore = await tokensOf(userId);

    let err: unknown;
    await withUpdateTrigger('users', userId, RAISE, async () => {
      err = await resetPassword(rawToken, NEW_PASSWORD).catch((e: unknown) => e);
    });

    expect(pgErrorCode(err)).toBe('P0001');
    expect((await resetRow(rawToken)).usedAt).toBeNull();
    expect(await passwordHashOf(userId)).toBe(hashBefore);
    expect(await tokensOf(userId)).toEqual(sessionsBefore);
    // The same token works once the fault is gone.
    await expect(resetPassword(rawToken, NEW_PASSWORD)).resolves.toHaveProperty('device');
    expect(await bcrypt.compare(NEW_PASSWORD, await passwordHashOf(userId))).toBe(true);
  });

  it('rolls the consume and the password write back when the session revoke fails (RD-3)', async () => {
    const userId = await makeUser();
    await createRefreshToken(userId, db);
    const rawToken = await makeResetToken(userId);
    const hashBefore = await passwordHashOf(userId);
    const sessionsBefore = await tokensOf(userId);

    let err: unknown;
    await withUpdateTrigger('refresh_tokens', userId, RAISE, async () => {
      err = await resetPassword(rawToken, NEW_PASSWORD).catch((e: unknown) => e);
    });

    expect(pgErrorCode(err)).toBe('P0001');
    expect((await resetRow(rawToken)).usedAt).toBeNull();
    expect(await passwordHashOf(userId)).toBe(hashBefore);
    expect(await tokensOf(userId)).toEqual(sessionsBefore);
    await expect(resetPassword(rawToken, NEW_PASSWORD)).resolves.toHaveProperty('device');
    expect(await bcrypt.compare(NEW_PASSWORD, await passwordHashOf(userId))).toBe(true);
  });

  it('revokes every live session of the user in the same commit as the reset, and no one else’s (RD-4)', async () => {
    const userId = await makeUser();
    const otherId = await makeUser();
    const liveA = await createRefreshToken(userId, db);
    const liveB = await createRefreshToken(userId, db);
    const loggedOut = await createRefreshToken(userId, db);
    await logoutSession(loggedOut.rawToken, userId);
    const loggedOutAt = new Date(Date.now() - 60 * 60 * 1000);
    await db
      .update(refreshTokens)
      .set({ revokedAt: loggedOutAt })
      .where(eq(refreshTokens.tokenHash, sha256(loggedOut.rawToken)));
    await createRefreshToken(otherId, db);
    const rawToken = await makeResetToken(userId);

    await resetPassword(rawToken, NEW_PASSWORD);

    expect(await bcrypt.compare(NEW_PASSWORD, await passwordHashOf(userId))).toBe(true);
    const byHash = new Map((await tokensOf(userId)).map((r) => [r.tokenHash, r]));
    for (const live of [liveA, liveB]) {
      const row = byHash.get(sha256(live.rawToken));
      expect(row?.revokedReason).toBe('PASSWORD_RESET');
      expect(row?.revokedAt).not.toBeNull();
    }
    // Already revoked rows keep their original reason and time.
    expect(byHash.get(sha256(loggedOut.rawToken))).toMatchObject({
      revokedReason: 'LOGOUT',
      revokedAt: loggedOutAt,
    });
    const others = await tokensOf(otherId);
    expect(others).toHaveLength(1);
    expect(others[0]).toMatchObject({ revokedAt: null, revokedReason: null });

    // Same commit: every row the reset wrote carries the same writing transaction id.
    const { rows } = await db.execute<{ xmin: string }>(sql`
      SELECT xmin::text AS xmin FROM password_reset_tokens WHERE token_hash = ${sha256(rawToken)}
      UNION ALL SELECT xmin::text FROM users WHERE id = ${userId}
      UNION ALL SELECT xmin::text FROM refresh_tokens
        WHERE user_id = ${userId} AND revoked_reason = 'PASSWORD_RESET'
    `);
    expect(rows).toHaveLength(4);
    expect(new Set(rows.map((r) => r.xmin)).size).toBe(1);
  });

  it('lets a waiting redeem through when the transaction holding the token rolls back (RD-5)', async () => {
    const userId = await makeUser();
    const session = await createRefreshToken(userId, db);
    const rawToken = await makeResetToken(userId);

    // T1 runs the conditional consume by hand and holds its transaction open.
    const t1 = await openTx();
    let t2: Promise<unknown> | undefined;
    let t2Waited: number | undefined;
    let result: unknown;
    try {
      const consumed = await t1.client.query(CONSUME_SQL, [sha256(rawToken)]);
      expect(consumed.rows).toEqual([{ user_id: userId }]);

      t2 = outcome(resetPassword(rawToken, NEW_PASSWORD));
      t2Waited = await waiterOn(t1.pid, t2);
      await t1.abandon();
      result = await t2;
    } finally {
      await t1.abandon();
      await t2;
    }

    expect(t2Waited, 'resetPassword never blocked on T1').toBeDefined();
    expect(result).toBe('ok');
    expect(await bcrypt.compare(NEW_PASSWORD, await passwordHashOf(userId))).toBe(true);
    expect((await resetRow(rawToken)).usedAt).not.toBeNull();
    const [revoked] = await tokensOf(userId);
    expect(revoked?.tokenHash).toBe(sha256(session.rawToken));
    expect(revoked?.revokedReason).toBe('PASSWORD_RESET');
  });

  it('invalidates the user’s other unused reset tokens in the same commit, and no one else’s (RD-6)', async () => {
    const userId = await makeUser();
    const otherId = await makeUser();
    const tokenA = await makeResetToken(userId);
    const tokenB = await makeResetToken(userId);
    const usedEarlier = new Date(Date.now() - 60 * 60 * 1000);
    const tokenD = await makeResetToken(userId, { usedAt: usedEarlier });
    const tokenC = await makeResetToken(otherId);

    await resetPassword(tokenA, 'password-from-a');

    const err = await resetPassword(tokenB, 'password-from-b').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).statusCode).toBe(400);
    expect((err as ValidationError).message).toBe(INVALID);
    expect(await bcrypt.compare('password-from-a', await passwordHashOf(userId))).toBe(true);

    // B was marked used by A's redeem, in A's commit. D was already used and keeps its time.
    const usedAt = new Map((await resetRowsOf(userId)).map((r) => [r.tokenHash, r.usedAt]));
    expect(usedAt.get(sha256(tokenA))).not.toBeNull();
    expect(usedAt.get(sha256(tokenB))).not.toBeNull();
    expect(usedAt.get(sha256(tokenD))).toEqual(usedEarlier);
    const { rows } = await db.execute<{ token_hash: string; xmin: string }>(sql`
      SELECT token_hash, xmin::text AS xmin FROM password_reset_tokens WHERE user_id = ${userId}
    `);
    const xmin = new Map(rows.map((r) => [r.token_hash, r.xmin]));
    expect(xmin.get(sha256(tokenB))).toBe(xmin.get(sha256(tokenA)));

    // Another user's outstanding token is untouched and still redeems.
    expect((await resetRow(tokenC)).usedAt).toBeNull();
    await expect(resetPassword(tokenC, 'password-from-c')).resolves.toHaveProperty('device');
    expect(await bcrypt.compare('password-from-c', await passwordHashOf(otherId))).toBe(true);
  });

  it('leaves no checked-out client or open transaction behind after 50 invalid resets (RD-7)', async () => {
    const userId = await makeUser();
    const used = await makeResetToken(userId, { usedAt: new Date(Date.now() - 60_000) });
    const expired = await makeResetToken(userId, { expiresAt: new Date(Date.now() - 1000) });

    for (let i = 0; i < 50; i++) {
      const token = [used, expired, `unknown-${randomUUID()}`][i % 3]!;
      await expect(resetPassword(token, NEW_PASSWORD)).rejects.toBeInstanceOf(ValidationError);
    }

    expect(pool.waitingCount).toBe(0);
    expect(pool.idleCount).toBe(pool.totalCount);
    const { rows } = await pool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM pg_stat_activity ' +
        "WHERE datname = current_database() AND backend_type = 'client backend' " +
        "AND state LIKE 'idle in transaction%' AND pid <> pg_backend_pid()",
    );
    expect(rows[0]!.n).toBe(0);
  });

  it('answers 400 when two links of one user deadlock on each other, and leaves both used (RD-8)', async () => {
    const userId = await makeUser();
    const session = await createRefreshToken(userId, db);
    const tokenA = await makeResetToken(userId);
    const tokenB = await makeResetToken(userId);
    const hashBefore = await passwordHashOf(userId);

    // The holder plays a redeem of A: the consume now, the sibling UPDATE below.
    const holder = await openTx();
    let redeemB: Promise<unknown> | undefined;
    let blocked: number | undefined;
    let holderSibling: unknown;
    let result: unknown;
    try {
      // resetPassword(B) starts waiting first, on the 1 s server default. Postgres checks a waiter
      // for deadlock once, after its own timeout, so B's check comes first and B is the victim.
      await holder.client.query("SET LOCAL deadlock_timeout = '10s'");
      const consumed = await holder.client.query(CONSUME_SQL, [sha256(tokenA)]);
      expect(consumed.rows).toEqual([{ user_id: userId }]);

      // resetPassword(B) consumes B, then blocks on A in its sibling UPDATE.
      redeemB = outcome(resetPassword(tokenB, 'password-from-b'));
      blocked = await waiterOn(holder.pid, redeemB);

      // The holder's sibling UPDATE needs B: the cycle closes.
      holderSibling = await holder.client
        .query(
          'UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL',
          [userId],
        )
        .then(
          (r) => r.rowCount,
          (e: unknown) => pgErrorCode(e) ?? e,
        );
      // Commit before awaiting B: if no deadlock formed, B is still queued behind the holder.
      await holder.commit();
      result = await redeemB;
    } finally {
      await holder.abandon();
      await redeemB;
    }

    expect(blocked, 'resetPassword(B) never blocked on the holder').toBeDefined();
    // B's transaction rolled back, so the holder's sibling UPDATE went on to mark B used.
    expect(
      holderSibling,
      'holder sibling UPDATE: 1 = marked B after B rolled back, 0 = no deadlock formed, 40P01 = holder was the victim',
    ).toBe(1);
    expect(result).toBeInstanceOf(ValidationError);
    expect((result as ValidationError).statusCode).toBe(400);
    expect((result as ValidationError).message).toBe(INVALID);

    const usedAt = new Map((await resetRowsOf(userId)).map((r) => [r.tokenHash, r.usedAt]));
    expect(usedAt.get(sha256(tokenA))).not.toBeNull();
    expect(usedAt.get(sha256(tokenB))).not.toBeNull();
    // The 400 wrote no password and revoked no session.
    expect(await passwordHashOf(userId)).toBe(hashBefore);
    const sessions = await tokensOf(userId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ tokenHash: sha256(session.rawToken), revokedAt: null });
  });

  it('refuses a Google row with the invalid-token error, burns its tokens in one commit, and revokes nothing (RD-9)', async () => {
    const userId = await makeUser({ googleId: `realdb-sub-${randomUUID()}` });
    const session = await createRefreshToken(userId, db);
    const tokenA = await makeResetToken(userId);
    const tokenB = await makeResetToken(userId);

    const err = await resetPassword(tokenA, NEW_PASSWORD).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).message).toBe(INVALID);
    expect(await passwordHashOrNull(userId)).toBeNull();
    // Burned, not rolled back: both tokens are used, written by one transaction.
    expect((await resetRow(tokenA)).usedAt).not.toBeNull();
    expect((await resetRow(tokenB)).usedAt).not.toBeNull();
    const { rows } = await db.execute<{ xmin: string }>(sql`
      SELECT xmin::text AS xmin FROM password_reset_tokens WHERE user_id = ${userId}
    `);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.xmin)).size).toBe(1);
    const sessions = await tokensOf(userId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ tokenHash: sha256(session.rawToken), revokedAt: null });
  });

  it('sees a google_id committed while the reset waited on the session lock (RD-10)', async () => {
    const userId = await makeUser();
    const session = await createRefreshToken(userId, db);
    const rawToken = await makeResetToken(userId);
    const hashBefore = await passwordHashOf(userId);
    const warn = vi.spyOn(logger, 'warn');

    // The holder takes S as production does, lets the reset queue behind it, then links a Google
    // identity and commits. The reset's UPDATE runs after that commit and must see it.
    let holdingPid!: (pid: number) => void;
    const holding = new Promise<number>((resolve) => {
      holdingPid = resolve;
    });
    let proceed!: () => void;
    const proceeded = new Promise<void>((resolve) => {
      proceed = resolve;
    });
    const holder = db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '8s'`); // hang guard
      await acquireUserSessionLock(tx, userId);
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      holdingPid(rows[0]!.pid);
      await proceeded;
      await tx
        .update(users)
        .set({ googleId: `realdb-linked-${randomUUID()}` })
        .where(eq(users.id, userId));
    });
    const holderOutcome = holder.then(
      () => 'ok' as const,
      (e: unknown) => e,
    );
    let warned: unknown[][] = [];
    let reset: Promise<unknown> | undefined;
    let waited: number | undefined;
    let result: unknown;
    try {
      const pid = await Promise.race([holding, holderOutcome.then((e) => Promise.reject(e))]);
      reset = outcome(resetPassword(rawToken, NEW_PASSWORD));
      waited = await waiterOn(pid, reset);
      proceed();
      expect(await holderOutcome).toBe('ok');
      result = await reset;
    } finally {
      proceed();
      await holderOutcome;
      await reset;
      warned = [...warn.mock.calls];
      warn.mockRestore();
    }

    expect(waited, 'resetPassword never blocked on the S holder').toBeDefined();
    expect(result).toBeInstanceOf(ValidationError);
    expect((result as ValidationError).message).toBe(INVALID);
    expect(await passwordHashOf(userId)).toBe(hashBefore);
    expect((await resetRow(rawToken)).usedAt).not.toBeNull();
    const [row] = await tokensOf(userId);
    expect(row).toMatchObject({ tokenHash: sha256(session.rawToken), revokedAt: null });
    expect(warned).toContainEqual([
      { event: 'password_reset', outcome: 'refused_google', userId },
      expect.any(String),
    ]);
  });

  it('answers forgot-password with identical 200 bodies for a password user, a Google user and an unknown address, and mints a token only for the first (RD-11)', async () => {
    const passwordUser = await makeUser();
    const googleUser = await makeUser({ googleId: `realdb-sub-${randomUUID()}` });
    const emails = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(inArray(users.id, [passwordUser, googleUser]));
    const emailOf = (id: string) => emails.find((u) => u.id === id)!.email;
    const app = createApp();

    const bodies: string[] = [];
    for (const email of [
      emailOf(passwordUser),
      emailOf(googleUser),
      `realdb-unknown-${randomUUID()}@example.test`,
    ]) {
      const res = await supertest(app).post('/api/v1/auth/forgot-password').send({ email });
      expect(res.status).toBe(200);
      bodies.push(res.text);
    }
    await settleDetached();

    expect(new Set(bodies).size).toBe(1);
    expect(await resetRowsOf(passwordUser)).toHaveLength(1);
    expect(await resetRowsOf(googleUser)).toHaveLength(0);
  });
});
