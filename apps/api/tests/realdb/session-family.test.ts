import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import bcrypt from 'bcrypt';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client, Pool } from 'pg';
import supertest from 'supertest';
import { createApp } from '../../src/app';
import { config } from '../../src/config/index';
import { db, pool } from '../../src/db/client';
import { passwordResetTokens, refreshTokens } from '../../src/db/schema/auth';
import { users } from '../../src/db/schema/users';
import {
  createRefreshToken,
  loginUser,
  logoutSession,
  resetPassword,
  revokeAllUserTokens,
  rotateRefreshToken,
  signAccessToken,
  type AuthResult,
  type LogoutOutcome,
} from '../../src/modules/auth/auth.service';
import { acquireUserSessionLock } from '../../src/modules/auth/session-lock';
import { UnauthorizedError, ValidationError } from '../../src/utils/errors';
import { logger } from '../../src/utils/logger';
import { pgErrorCode } from '../../src/utils/pg-error';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). The logout session family
// (architecture/design-logout-session-family.md, Tests F1-F11, L1, L2, R1): logout ends the whole
// family, a replay of an ended session gets `Session ended`, and the per-user session lock S
// serializes rotation, logout, revoke-all, session issue and password reset. Races are forced: a
// per-user trigger parks one side on a gate lock the test holds, and a pg_blocking_pids or pg_locks
// poll confirms the other side has queued before the gate opens. Each case names the mutant it was
// watched failing against in a scratch worktree.

const app = createApp();
const MIGRATIONS = path.resolve(__dirname, '../../src/db/migrations');

// Test-only advisory key the gate triggers wait on (password-reset.test.ts uses 7_331_906).
const GATE_KEY = 7_331_907;
// session-lock.ts keeps this private; it must match SESSION_LOCK_CLASS there. A two-int advisory key
// shows in pg_locks as classid (first int), objid (second int, as an oid) and objsubid 2.
const SESSION_LOCK_CLASS = 7_331_002;
const GRACE_MS = config.jwt.refreshReuseGraceSeconds * 1000;
const PAST_GRACE_MS = GRACE_MS + 90_000;
const OLD_PASSWORD = 'old-password-1';
const NEW_PASSWORD = 'new-password-1';
const INVALID_RESET = 'Invalid or expired reset token';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Refresh 401s the BFD-7 client tells apart, as { message, details }.
const SESSION_ENDED = { message: 'Session ended', details: undefined };
const INVALID_REFRESH = { message: 'Invalid refresh token', details: undefined };

const noop = () => undefined;

interface TestUser {
  id: string;
  email: string;
}

const createdUserIds: string[] = [];

async function makeUser(): Promise<TestUser> {
  const email = `realdb-family-${randomUUID()}@example.test`;
  // Cost 4 keeps setup fast; resetPassword writes its own cost-12 hash.
  const passwordHash = await bcrypt.hash(OLD_PASSWORD, 4);
  const [row] = await db
    .insert(users)
    .values({ email, displayName: 'Realdb Family', passwordHash })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert returned no row');
  createdUserIds.push(row.id);
  return { id: row.id, email };
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function rowOf(rawToken: string) {
  const [row] = await db
    .select()
    .from(refreshTokens)
    .where(eq(refreshTokens.tokenHash, sha256(rawToken)));
  if (!row) throw new Error('refresh token row vanished');
  return row;
}

const tokensOf = (userId: string) =>
  db.select().from(refreshTokens).where(eq(refreshTokens.userId, userId));

const liveOf = (userId: string) =>
  db
    .select()
    .from(refreshTokens)
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));

const liveInFamily = (familyId: string) =>
  db
    .select()
    .from(refreshTokens)
    .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)));

async function reuseRevoked(userId: string) {
  return (await tokensOf(userId)).filter((r) => r.revokedReason === 'REUSE_DETECTED');
}

/** Moves a revocation back in time, past the reuse grace window. */
async function agePastGrace(rawToken: string): Promise<void> {
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date(Date.now() - PAST_GRACE_MS) })
    .where(eq(refreshTokens.tokenHash, sha256(rawToken)));
}

async function makeResetToken(userId: string): Promise<string> {
  const rawToken = randomBytes(32).toString('hex');
  await db.insert(passwordResetTokens).values({
    userId,
    tokenHash: sha256(rawToken),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  return rawToken;
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

/** Never rejects, so a race can be awaited, or left behind by a failed assertion, safely. */
function settle<T>(promise: Promise<T>): Promise<Settled<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
}

function valueOf<T>(result: Settled<T>): T {
  if (!result.ok) throw result.error;
  return result.value;
}

/** 'ok', or a 401 as { message, details } the way the client sees it; any other error as is. */
function asRefusal(result: Settled<unknown>): unknown {
  if (result.ok) return 'ok';
  if (result.error instanceof UnauthorizedError) {
    return { message: result.error.message, details: result.error.details };
  }
  return result.error;
}

const refresh = async (rawToken: string) => asRefusal(await settle(rotateRefreshToken(rawToken)));

/** Rejects if the promise has not settled within ms, so a starved pool can't hang the file. */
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

/**
 * Polls (bounded at 5 s) until `probe` returns a value. Returns undefined instead if `settled`
 * resolves first: the call being watched finished without ever reaching that state.
 */
async function pollFor<T>(
  probe: () => Promise<T | undefined>,
  label: string,
  settled?: Promise<unknown>,
): Promise<T | undefined> {
  let done = false;
  void settled?.then(() => {
    done = true;
  });
  const deadline = Date.now() + 5000;
  for (;;) {
    const found = await probe();
    if (found !== undefined) return found;
    if (done) return undefined;
    if (Date.now() > deadline) throw new Error(`${label}: not seen within 5 s`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** The backend blocked directly by `pid`, once there is one. */
const waiterOn = (pid: number, settled?: Promise<unknown>) =>
  pollFor(
    async () => {
      const { rows } = await pool.query<{ pid: number }>(
        'SELECT pid FROM pg_stat_activity ' +
          'WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))',
        [pid],
      );
      return rows[0]?.pid;
    },
    `a backend blocked by ${pid}`,
    settled,
  );

interface LockKey {
  locktype: string;
  classid: number | null;
  objid: string | null;
  objsubid: number | null;
}

/** The lock some backend other than `exclude` is queued on in this database, once there is one. */
const nextLockWait = (exclude: number[], settled?: Promise<unknown>) =>
  pollFor(
    async () => {
      const { rows } = await pool.query<LockKey & { pid: number }>(
        'SELECT l.pid, l.locktype, l.classid, l.objid::text AS objid, l.objsubid ' +
          'FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid ' +
          'WHERE a.datname = current_database() AND NOT l.granted AND l.pid <> ALL($1::int[])',
        [exclude],
      );
      const [wait] = rows;
      return wait && { pid: wait.pid, key: lockKey(wait) };
    },
    'a queued lock',
    settled,
  );

const lockKey = ({ locktype, classid, objid, objsubid }: LockKey): LockKey => ({
  locktype,
  classid,
  objid,
  objsubid,
});

/** S for `userId` as pg_locks shows it. */
async function sessionLockKey(userId: string): Promise<LockKey> {
  const { rows } = await pool.query<{ objid: string }>(
    'SELECT hashtext($1::uuid::text)::oid::text AS objid',
    [userId],
  );
  return { locktype: 'advisory', classid: SESSION_LOCK_CLASS, objid: rows[0]!.objid, objsubid: 2 };
}

interface Gate {
  /** The backend holding the gate: whatever is parked on it is blocked by this pid. */
  pid: number;
  /** Starts tracking a call; the cleanup awaits every tracked call before it drops the trigger. */
  track<T>(call: Promise<T>): Promise<Settled<T>>;
  open(): Promise<void>;
}

interface GateSpec {
  event: 'INSERT' | 'UPDATE';
  table: 'refresh_tokens' | 'password_reset_tokens';
  userId: string;
  /** An extra condition on NEW, ANDed into the trigger's WHEN. */
  when?: string;
}

/**
 * Parks matching writes until the test opens the gate: a BEFORE row trigger, on `userId`'s rows only,
 * waits on GATE_KEY, which a dedicated connection holds. The parked transaction keeps every lock it
 * already has, S included. A BEFORE UPDATE trigger fires after the row is locked; a BEFORE INSERT
 * trigger fires before the insert's foreign-key check. `userId` comes from gen_random_uuid() and DDL
 * can't take bind parameters, so its shape is checked before inlining.
 */
async function withGate(spec: GateSpec, run: (gate: Gate) => Promise<void>): Promise<void> {
  expect(spec.userId).toMatch(UUID_RE);
  const fn = 'realdb_session_gate';
  const trigger = `realdb_session_gate_${spec.table}`;
  const when = [`NEW.user_id = '${spec.userId}'`, ...(spec.when ? [spec.when] : [])].join(' AND ');
  await db.execute(
    sql.raw(`
    CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger AS $fn$
    BEGIN
      PERFORM pg_advisory_xact_lock(${GATE_KEY});
      RETURN NEW;
    END;
    $fn$ LANGUAGE plpgsql
  `),
  );
  await db.execute(sql.raw(`DROP TRIGGER IF EXISTS ${trigger} ON ${spec.table}`));
  await db.execute(
    sql.raw(`
    CREATE TRIGGER ${trigger}
      BEFORE ${spec.event} ON ${spec.table}
      FOR EACH ROW WHEN (${when})
      EXECUTE FUNCTION ${fn}()
  `),
  );

  const holder = await pool.connect();
  const tracked: Array<Promise<unknown>> = [];
  let held = false;
  const open = async () => {
    if (!held) return;
    held = false;
    await holder.query('SELECT pg_advisory_unlock($1)', [GATE_KEY]);
  };
  try {
    await holder.query('SELECT pg_advisory_lock($1)', [GATE_KEY]);
    held = true;
    const { rows } = await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await run({
      pid: rows[0]!.pid,
      track: (call) => {
        const settled = settle(call);
        tracked.push(settled);
        return settled;
      },
      open,
    });
  } finally {
    await open().catch(noop);
    // Destroy rather than return the connection, so no session lock can leak into the pool.
    holder.release(true);
    await within(Promise.all(tracked), 15_000, 'calls parked on the gate').catch(noop);
    // DROP TRIGGER needs the table to itself; the lock_timeout keeps a stuck call from hanging it.
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '8s'`);
      await tx.execute(sql.raw(`DROP TRIGGER IF EXISTS ${trigger} ON ${spec.table}`));
      await tx.execute(sql.raw(`DROP FUNCTION IF EXISTS ${fn}()`));
    });
  }
}

/**
 * Holds `userId`'s S in a transaction of its own until released. Taken through
 * acquireUserSessionLock, so the key can't drift from production's.
 */
async function holdSessionLock(
  userId: string,
): Promise<{ pid: number; release: () => Promise<void> }> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let holding!: (pid: number) => void;
  const held = new Promise<number>((resolve) => {
    holding = resolve;
  });
  const transaction = settle(
    db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '8s'`); // hang guard
      await acquireUserSessionLock(tx, userId);
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      holding(rows[0]!.pid);
      await released;
    }),
  );
  const first = await Promise.race([
    held.then((pid) => ({ pid })),
    transaction.then((ended) => ({ ended })),
  ]);
  if (!('pid' in first)) {
    throw first.ended.ok ? new Error('the S holder ended before taking S') : first.ended.error;
  }
  return {
    pid: first.pid,
    release: async () => {
      release();
      valueOf(await transaction);
    },
  };
}

/** FOR UPDATE NOWAIT on the token's row from a fresh transaction, rolled back at once. */
async function probeRowLock(rawToken: string): Promise<string> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { rowCount } = await client.query(
      'SELECT id FROM refresh_tokens WHERE token_hash = $1 FOR UPDATE NOWAIT',
      [sha256(rawToken)],
    );
    return rowCount === 1 ? 'ok' : `matched ${rowCount} rows`;
  } catch (err) {
    const code = pgErrorCode(err);
    if (code) return code;
    throw err;
  } finally {
    await client.query('ROLLBACK').catch(noop);
    client.release(true);
  }
}

/**
 * Cancels every wait on `userId`'s S, from a connection outside the app pool. The cancelled
 * transactions roll back and hand their connections back, so a starved S holder can finish.
 */
async function cancelSessionLockWaits(userId: string): Promise<void> {
  const rescue = new Client({ connectionString: process.env.DATABASE_URL });
  await rescue.connect();
  try {
    await rescue.query(
      "SELECT pg_cancel_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND NOT granted " +
        'AND classid = $1 AND objid = hashtext($2::uuid::text)::oid AND objsubid = 2',
      [SESSION_LOCK_CLASS, userId],
    );
  } finally {
    await rescue.end();
  }
}

function bearer(user: TestUser): string {
  return `Bearer ${signAccessToken({ sub: user.id, email: user.email, role: 'USER' })}`;
}

const httpLogout = (user: TestUser, rawToken: string) =>
  supertest(app)
    .post('/api/v1/auth/logout')
    .set('Authorization', bearer(user))
    .set('Cookie', `refreshToken=${rawToken}`)
    .set('X-CSRF-Token', '1');

const httpRefresh = (rawToken: string) =>
  supertest(app)
    .post('/api/v1/auth/refresh')
    .set('Cookie', `refreshToken=${rawToken}`)
    .set('X-CSRF-Token', '1');

const setCookieOf = (res: supertest.Response) =>
  ([] as string[]).concat(res.headers['set-cookie'] ?? []).join('; ');

afterEach(async () => {
  vi.restoreAllMocks();
  if (createdUserIds.length > 0) {
    // refresh_tokens and password_reset_tokens cascade with the user.
    await db.delete(users).where(inArray(users.id, createdUserIds.splice(0)));
  }
});

afterAll(async () => {
  // loginUser and rotateRefreshToken write throttle and grant rows, which have no foreign key to
  // users, so deleting the test users doesn't remove them. Realdb files run one at a time.
  await db.execute(sql`DELETE FROM login_throttle`);
  await db.execute(sql`DELETE FROM device_trust_grants`);
  await pool.end();
});

describe('logout session family against real Postgres', () => {
  it('ends the whole family when logout queues behind a rotation of the same token (F1)', async () => {
    // Kills: no S in logout; logout revoking only the presented row; no S in rotation. In each, the
    // logout's UPDATE runs on a snapshot taken while C1' was uncommitted, so C1' survives.
    const user = await makeUser();
    const c1 = await createRefreshToken(user.id, db);
    const family = (await rowOf(c1.rawToken)).familyId;

    let rotation!: Settled<AuthResult>;
    let logout!: Settled<LogoutOutcome>;
    let logoutWaited: number | undefined;
    await withGate({ event: 'INSERT', table: 'refresh_tokens', userId: user.id }, async (gate) => {
      // rotate(C1) takes S, marks C1 ROTATED and parks inserting C1'.
      const rotating = gate.track(rotateRefreshToken(c1.rawToken));
      const rotationPid = await waiterOn(gate.pid, rotating);
      expect(rotationPid, 'rotate(C1) never parked at its successor insert').toBeDefined();
      const loggingOut = gate.track(logoutSession(c1.rawToken, user.id));
      logoutWaited = await waiterOn(rotationPid!, loggingOut);
      await gate.open();
      [rotation, logout] = await Promise.all([rotating, loggingOut]);
    });

    expect(logoutWaited, 'logout never queued behind the rotation').toBeDefined();
    const successor = valueOf(rotation);
    expect(valueOf(logout)).toBe('revoked');
    expect((await rowOf(c1.rawToken)).revokedReason).toBe('ROTATED');
    expect((await rowOf(successor.refreshToken)).revokedReason).toBe('LOGOUT');
    expect(await liveInFamily(family)).toEqual([]);
    // The rotation's Set-Cookie can land after the logout's clear; that token is a logged-out replay.
    expect(await refresh(successor.refreshToken)).toEqual(SESSION_ENDED);
  });

  it('refuses a rotation that queued behind a logout of its family: Session ended, no successor, no revoke-all (F1b)', async () => {
    // Behaviour check, as the design says: a rotation without S still blocks on C1's row lock here
    // (the BEFORE UPDATE trigger fires after the row is locked), so this can't kill that mutant; F1,
    // F2 and F1c do. Kills: rotation treating an ended family as reuse (device B gets revoked).
    const user = await makeUser();
    const c1 = await createRefreshToken(user.id, db);
    const deviceB = await createRefreshToken(user.id, db);

    let logout!: Settled<LogoutOutcome>;
    let rotation!: Settled<AuthResult>;
    let rotationWaited: number | undefined;
    await withGate(
      {
        event: 'UPDATE',
        table: 'refresh_tokens',
        userId: user.id,
        when: "NEW.revoked_reason = 'LOGOUT'",
      },
      async (gate) => {
        // logout(C1) takes S and parks in its family UPDATE, holding C1's row lock.
        const loggingOut = gate.track(logoutSession(c1.rawToken, user.id));
        const logoutPid = await waiterOn(gate.pid, loggingOut);
        expect(logoutPid, 'logout never parked in its family UPDATE').toBeDefined();
        const rotating = gate.track(rotateRefreshToken(c1.rawToken));
        rotationWaited = await waiterOn(logoutPid!, rotating);
        await gate.open();
        [logout, rotation] = await Promise.all([loggingOut, rotating]);
      },
    );

    expect(rotationWaited, 'the rotation never queued behind the logout').toBeDefined();
    expect(valueOf(logout)).toBe('revoked');
    expect(asRefusal(rotation)).toEqual(SESSION_ENDED);
    const rows = await tokensOf(user.id);
    expect(rows).toHaveLength(2);
    expect(await reuseRevoked(user.id)).toEqual([]);
    expect((await rowOf(deviceB.rawToken)).revokedAt).toBeNull();
  });

  it('makes rotation wait on S before it touches the token row (F1c)', async () => {
    // Kills: S taken after the conditional UPDATE (the probe gets 55P03); no S at all (the rotation
    // never queues, and the wait below throws instead of skipping the probe).
    const user = await makeUser();
    const c1 = await createRefreshToken(user.id, db);

    const holder = await holdSessionLock(user.id);
    let rotating: Promise<Settled<AuthResult>> | undefined;
    let queuedOn: LockKey | undefined;
    let probe: string | undefined;
    try {
      rotating = settle(rotateRefreshToken(c1.rawToken));
      const wait = await nextLockWait([holder.pid], rotating);
      if (!wait) throw new Error('rotate(C1) finished without ever queuing on a lock');
      queuedOn = wait.key;
      probe = await probeRowLock(c1.rawToken);
    } finally {
      await holder.release();
      await rotating;
    }

    expect(queuedOn).toEqual(await sessionLockKey(user.id));
    expect(probe, 'FOR UPDATE NOWAIT on C1 while the rotation waits on S').toBe('ok');
    const successor = valueOf(await rotating);
    expect((await rowOf(successor.refreshToken)).revokedAt).toBeNull();
  });

  it('ends the family when a stale token logs out while the head is rotating (F2)', async () => {
    // Kills: no S in rotation. logout(C1) takes S at once, its UPDATE waits on C1', skips it once the
    // rotation commits, and never sees C1''. Also kills logout revoking only the presented row.
    const user = await makeUser();
    const c1 = await createRefreshToken(user.id, db);
    const head = await rotateRefreshToken(c1.rawToken);
    const family = (await rowOf(c1.rawToken)).familyId;

    let rotation!: Settled<AuthResult>;
    let logout!: Settled<LogoutOutcome>;
    let logoutWaited: number | undefined;
    await withGate({ event: 'INSERT', table: 'refresh_tokens', userId: user.id }, async (gate) => {
      const rotating = gate.track(rotateRefreshToken(head.refreshToken));
      const rotationPid = await waiterOn(gate.pid, rotating);
      expect(rotationPid, "rotate(C1') never parked at its successor insert").toBeDefined();
      const loggingOut = gate.track(logoutSession(c1.rawToken, user.id));
      logoutWaited = await waiterOn(rotationPid!, loggingOut);
      await gate.open();
      [rotation, logout] = await Promise.all([rotating, loggingOut]);
    });

    expect(logoutWaited, 'logout never queued behind the rotation').toBeDefined();
    const newest = valueOf(rotation);
    expect(valueOf(logout)).toBe('revoked');
    expect((await rowOf(newest.refreshToken)).revokedReason).toBe('LOGOUT');
    expect(await liveInFamily(family)).toEqual([]);
  });

  it('answers Session ended to a refresh after logout, at any age, and leaves the other device alone (F3)', async () => {
    // Kills: LOGOUT classed as reuse (Invalid refresh token, device B revoked); LOGOUT given the
    // grace window (the aged replay becomes reuse).
    const user = await makeUser();
    const deviceA = await createRefreshToken(user.id, db);
    const deviceB = await createRefreshToken(user.id, db);

    const out = await httpLogout(user, deviceA.rawToken);
    expect(out.status).toBe(204);
    expect(setCookieOf(out)).toContain('refreshToken=;');
    expect(setCookieOf(out)).toContain('Max-Age=0');

    const replay = await httpRefresh(deviceA.rawToken);
    expect(replay.status).toBe(401);
    expect(replay.body.error.message).toBe('Session ended');
    expect(replay.body.error.details).toBeUndefined();

    await agePastGrace(deviceA.rawToken);
    expect(await refresh(deviceA.rawToken)).toEqual(SESSION_ENDED);

    expect(await reuseRevoked(user.id)).toEqual([]);
    expect((await rowOf(deviceA.rawToken)).revokedReason).toBe('LOGOUT');
    expect((await rowOf(deviceB.rawToken)).revokedAt).toBeNull();
    await expect(rotateRefreshToken(deviceB.rawToken)).resolves.toMatchObject({
      refreshToken: expect.any(String),
    });
  });

  it('answers Session ended to a grace-window replay once its family is logged out (F3 variant)', async () => {
    // Kills: a dead family within grace classed as superseded ('Refresh token already rotated').
    expect(GRACE_MS).toBeGreaterThan(0);
    const user = await makeUser();
    const c1 = await createRefreshToken(user.id, db);
    const deviceB = await createRefreshToken(user.id, db);
    const head = await rotateRefreshToken(c1.rawToken);
    expect(await logoutSession(head.refreshToken, user.id)).toBe('revoked');

    expect(await refresh(c1.rawToken)).toEqual(SESSION_ENDED);

    expect(await reuseRevoked(user.id)).toEqual([]);
    expect((await rowOf(deviceB.rawToken)).revokedAt).toBeNull();
  });

  it('answers 204 to a logout presenting another user’s cookie, sets no cookie and writes nothing (F4)', async () => {
    // Kills: the ownership check removed (the service says revoked and the controller clears the
    // cookie; the user_id in the family UPDATE alone keeps B's row safe).
    const alice = await makeUser();
    const bob = await makeUser();
    await createRefreshToken(alice.id, db);
    const bobs = await createRefreshToken(bob.id, db);
    const versions = async () =>
      (
        await db.execute<{ token_hash: string; xmin: string }>(sql`
          SELECT token_hash, xmin::text AS xmin FROM refresh_tokens
          WHERE user_id IN (${alice.id}, ${bob.id}) ORDER BY token_hash
        `)
      ).rows;
    const before = await versions();

    const res = await httpLogout(alice, bobs.rawToken);
    expect(res.status).toBe(204);
    expect(res.headers['set-cookie']).toBeUndefined();
    expect(await logoutSession(bobs.rawToken, alice.id)).toBe('foreign');

    // Same row versions: neither call wrote anything.
    expect(await versions()).toEqual(before);
    expect(await liveOf(bob.id)).toHaveLength(1);
  });

  it('leaves no live session when revoke-all queues behind a rotation (F5)', async () => {
    // Kills: no S in revokeAllUserTokens (its UPDATE waits on C1, skips it, and never sees C1').
    const user = await makeUser();
    const c1 = await createRefreshToken(user.id, db);

    let rotation!: Settled<AuthResult>;
    let revoke!: Settled<void>;
    let revokeWaited: number | undefined;
    await withGate({ event: 'INSERT', table: 'refresh_tokens', userId: user.id }, async (gate) => {
      const rotating = gate.track(rotateRefreshToken(c1.rawToken));
      const rotationPid = await waiterOn(gate.pid, rotating);
      expect(rotationPid, 'rotate(C1) never parked at its successor insert').toBeDefined();
      const revoking = gate.track(revokeAllUserTokens(user.id, 'PASSWORD_RESET', db));
      revokeWaited = await waiterOn(rotationPid!, revoking);
      await gate.open();
      [rotation, revoke] = await Promise.all([rotating, revoking]);
    });

    expect(revokeWaited, 'revoke-all never queued behind the rotation').toBeDefined();
    valueOf(revoke);
    const successor = valueOf(rotation);
    expect((await rowOf(successor.refreshToken)).revokedReason).toBe('PASSWORD_RESET');
    expect(await liveOf(user.id)).toEqual([]);
  });

  it('leaves no live session when a password reset queues behind a rotation (F5, through resetPassword)', async () => {
    // Kills: reset with no S at all. Removing only reset's own S, or only revoke-all's, still passes:
    // either one serializes the reset with the rotation.
    const user = await makeUser();
    const c1 = await createRefreshToken(user.id, db);
    const link = await makeResetToken(user.id);

    let rotation!: Settled<AuthResult>;
    let reset!: Settled<void>;
    let resetWaited: number | undefined;
    await withGate({ event: 'INSERT', table: 'refresh_tokens', userId: user.id }, async (gate) => {
      const rotating = gate.track(rotateRefreshToken(c1.rawToken));
      const rotationPid = await waiterOn(gate.pid, rotating);
      expect(rotationPid, 'rotate(C1) never parked at its successor insert').toBeDefined();
      const resetting = gate.track(resetPassword(link, NEW_PASSWORD));
      resetWaited = await waiterOn(rotationPid!, resetting);
      await gate.open();
      [rotation, reset] = await Promise.all([rotating, resetting]);
    });

    expect(resetWaited, 'the reset never queued behind the rotation').toBeDefined();
    valueOf(reset);
    const successor = valueOf(rotation);
    expect((await rowOf(successor.refreshToken)).revokedReason).toBe('PASSWORD_RESET');
    expect(await liveOf(user.id)).toEqual([]);
  });

  it('answers Session ended to a token from before a password reset, and keeps the new login live (F6)', async () => {
    // Kills: the old rule that any non-ROTATED replay is reuse (its revoke-all kills the new login);
    // PASSWORD_RESET given the grace window (the aged replay becomes reuse).
    const user = await makeUser();
    const before = await loginUser({ email: user.email, password: OLD_PASSWORD });
    await resetPassword(await makeResetToken(user.id), NEW_PASSWORD);
    const fresh = await loginUser({ email: user.email, password: NEW_PASSWORD });

    expect(await refresh(before.refreshToken)).toEqual(SESSION_ENDED);
    await agePastGrace(before.refreshToken);
    expect(await refresh(before.refreshToken)).toEqual(SESSION_ENDED);

    expect((await rowOf(before.refreshToken)).revokedReason).toBe('PASSWORD_RESET');
    expect((await rowOf(fresh.refreshToken)).revokedAt).toBeNull();
    expect(await reuseRevoked(user.id)).toEqual([]);
    await expect(rotateRefreshToken(fresh.refreshToken)).resolves.toMatchObject({
      refreshToken: expect.any(String),
    });
  });

  it('starts a family per login, passes it to every successor, and keeps one live row per family under contention (F7)', async () => {
    // Kills: rotation not passing familyId (each successor would start a family of its own).
    const user = await makeUser();
    const a = await loginUser({ email: user.email, password: OLD_PASSWORD });
    const b = await loginUser({ email: user.email, password: OLD_PASSWORD });
    const familyA = (await rowOf(a.refreshToken)).familyId;
    const familyB = (await rowOf(b.refreshToken)).familyId;
    expect(familyA).not.toBe(familyB);

    const a1 = await rotateRefreshToken(a.refreshToken);
    expect((await rowOf(a1.refreshToken)).familyId).toBe(familyA);

    const results = await Promise.all(
      Array.from({ length: 8 }, () => settle(rotateRefreshToken(a1.refreshToken))),
    );
    const winners = results.flatMap((r) => (r.ok ? [r.value] : []));
    expect(winners).toHaveLength(1);
    for (const r of results.filter((x) => !x.ok)) {
      expect(asRefusal(r)).toEqual({
        message: 'Refresh token already rotated',
        details: { reason: 'ROTATED_RECENTLY' },
      });
    }
    expect((await rowOf(winners[0]!.refreshToken)).familyId).toBe(familyA);

    const { rows } = await db.execute<{ family_id: string; live: number; total: number }>(sql`
      SELECT family_id, count(*) FILTER (WHERE revoked_at IS NULL)::int AS live, count(*)::int AS total
      FROM refresh_tokens WHERE user_id = ${user.id} GROUP BY family_id
    `);
    expect(
      Object.fromEntries(rows.map((r) => [r.family_id, { live: r.live, total: r.total }])),
    ).toEqual({
      [familyA]: { live: 1, total: 3 },
      [familyB]: { live: 1, total: 1 },
    });
  });

  it('treats an aged ROTATED replay as reuse even after the thief logged the family out (F9)', async () => {
    // Kills: family liveness gating reuse (the dead family would make the replay 'ended' and spare B).
    const user = await makeUser();
    const c1 = await createRefreshToken(user.id, db);
    const deviceB = await createRefreshToken(user.id, db);
    const thief = await rotateRefreshToken(c1.rawToken);
    expect(await logoutSession(thief.refreshToken, user.id)).toBe('revoked');
    await agePastGrace(c1.rawToken);

    expect(await refresh(c1.rawToken)).toEqual(INVALID_REFRESH);

    expect((await rowOf(deviceB.rawToken)).revokedReason).toBe('REUSE_DETECTED');
    expect((await rowOf(c1.rawToken)).revokedReason).toBe('ROTATED');
    expect(await liveOf(user.id)).toEqual([]);
    // A REUSE_DETECTED token's own replay is just ended: one alarm, not a second revoke-all.
    expect(await refresh(deviceB.rawToken)).toEqual(SESSION_ENDED);
  });

  it('makes logout with an aged ROTATED token a reuse alarm that revokes every session, then 204 and a clear (F10)', async () => {
    // Kills: logout skipping classification (it would end C1's family only and leave B live).
    const user = await makeUser();
    const c1 = await createRefreshToken(user.id, db);
    const deviceB = await createRefreshToken(user.id, db);
    const head = await rotateRefreshToken(c1.rawToken);
    await agePastGrace(c1.rawToken);

    const res = await httpLogout(user, c1.rawToken);
    expect(res.status).toBe(204);
    expect(setCookieOf(res)).toContain('Max-Age=0');

    expect((await rowOf(head.refreshToken)).revokedReason).toBe('REUSE_DETECTED');
    expect((await rowOf(deviceB.rawToken)).revokedReason).toBe('REUSE_DETECTED');
    expect((await rowOf(c1.rawToken)).revokedReason).toBe('ROTATED');
    expect(await liveOf(user.id)).toEqual([]);
  });

  it('ends only the family when logout presents a ROTATED token inside the grace window (F10)', async () => {
    // Kills: logout classifying without the grace (a within-grace token would trip revoke-all).
    expect(GRACE_MS).toBeGreaterThan(0);
    const user = await makeUser();
    const c1 = await createRefreshToken(user.id, db);
    const deviceB = await createRefreshToken(user.id, db);
    const head = await rotateRefreshToken(c1.rawToken);

    expect(await logoutSession(c1.rawToken, user.id)).toBe('revoked');

    expect((await rowOf(head.refreshToken)).revokedReason).toBe('LOGOUT');
    expect((await rowOf(deviceB.rawToken)).revokedAt).toBeNull();
    expect(await reuseRevoked(user.id)).toEqual([]);
  });

  it('makes a victim’s logout with an aged token a reuse alarm even after the thief ended the family (F10b)', async () => {
    // Kills: logout's reuse gated on family liveness (the dead family would turn it into a plain end).
    const user = await makeUser();
    const c1 = await createRefreshToken(user.id, db);
    const deviceB = await createRefreshToken(user.id, db);
    const thief = await rotateRefreshToken(c1.rawToken);
    expect(await logoutSession(thief.refreshToken, user.id)).toBe('revoked');
    await agePastGrace(c1.rawToken);

    expect(await logoutSession(c1.rawToken, user.id)).toBe('reuse');

    expect((await rowOf(deviceB.rawToken)).revokedReason).toBe('REUSE_DETECTED');
    expect((await rowOf(thief.refreshToken)).revokedReason).toBe('LOGOUT');
    expect((await rowOf(c1.rawToken)).revokedReason).toBe('ROTATED');
    expect(await liveOf(user.id)).toEqual([]);
  });

  it('serializes two resets of one user on S: one wins, the other gets 400, and no deadlock is hidden (R1)', async () => {
    // Kills: reset not taking S first. Both consumes then run, the second reset queues on the gate
    // instead of S, and once released the sibling UPDATEs deadlock behind a 400 from the backstop.
    const user = await makeUser();
    const linkA = await makeResetToken(user.id);
    const linkB = await makeResetToken(user.id);
    const errorLog = vi.spyOn(logger, 'error');

    let first!: Settled<void>;
    let second!: Settled<void>;
    let queuedOn: LockKey | undefined;
    await withGate(
      { event: 'UPDATE', table: 'password_reset_tokens', userId: user.id },
      async (gate) => {
        // Reset A takes S, then parks consuming link A.
        const a = gate.track(resetPassword(linkA, 'password-from-a'));
        const aPid = await waiterOn(gate.pid, a);
        expect(aPid, 'reset A never parked at its consume').toBeDefined();
        const b = gate.track(resetPassword(linkB, 'password-from-b'));
        queuedOn = (await nextLockWait([aPid!, gate.pid], b))?.key;
        await gate.open();
        [first, second] = await Promise.all([a, b]);
      },
    );

    // Reset B waited on S itself (advisory, class 7331002, objsubid 2), not on a row.
    expect(queuedOn).toEqual(await sessionLockKey(user.id));
    expect(errorLog).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: 'password_reset', outcome: 'deadlock' }),
      expect.anything(),
    );
    valueOf(first);
    expect(second.ok).toBe(false);
    const refused = (second as { error: unknown }).error;
    expect(refused).toBeInstanceOf(ValidationError);
    expect(refused).toMatchObject({ statusCode: 400, message: INVALID_RESET });

    const links = await db
      .select({ tokenHash: passwordResetTokens.tokenHash, usedAt: passwordResetTokens.usedAt })
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.userId, user.id));
    expect(links).toHaveLength(2);
    expect(links.every((l) => l.usedAt !== null)).toBe(true);
    const [stored] = await db
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, user.id));
    expect(await bcrypt.compare('password-from-a', stored!.passwordHash!)).toBe(true);
  });

  it('revokes a session issued while a password reset waited on S (L1)', async () => {
    // Kills: session issue without S (the reset's revoke-all misses the uncommitted login row, which
    // then commits live).
    const user = await makeUser();
    const link = await makeResetToken(user.id);

    let login!: Settled<AuthResult>;
    let reset!: Settled<void>;
    let resetWaited: number | undefined;
    await withGate({ event: 'INSERT', table: 'refresh_tokens', userId: user.id }, async (gate) => {
      // The login has verified the password and taken S; it parks inserting its session row.
      const loggingIn = gate.track(loginUser({ email: user.email, password: OLD_PASSWORD }));
      const loginPid = await waiterOn(gate.pid, loggingIn);
      expect(loginPid, 'login never parked at its session insert').toBeDefined();
      const resetting = gate.track(resetPassword(link, NEW_PASSWORD));
      resetWaited = await waiterOn(loginPid!, resetting);
      await gate.open();
      [login, reset] = await Promise.all([loggingIn, resetting]);
    });

    valueOf(reset);
    // The login took S first, so it was issued, and the reset's revoke-all then saw its row.
    const issued = valueOf(login);
    expect(await liveOf(user.id)).toEqual([]);
    expect((await rowOf(issued.refreshToken)).revokedReason).toBe('PASSWORD_RESET');
    expect(resetWaited, 'the reset never queued behind the login').toBeDefined();
    expect(await refresh(issued.refreshToken)).toEqual(SESSION_ENDED);
  });

  it('refuses a login that verified the old password while a reset held S: 401 and no session (L2)', async () => {
    // Kills: no password-hash re-check under S (the login would insert a session bought with the old
    // password). Session issue without S fails it too.
    const user = await makeUser();
    const seeded = await createRefreshToken(user.id, db);
    const link = await makeResetToken(user.id);
    const warn = vi.spyOn(logger, 'warn');

    let reset!: Settled<void>;
    let login!: Settled<AuthResult>;
    let loginWaited: number | undefined;
    await withGate(
      {
        event: 'UPDATE',
        table: 'refresh_tokens',
        userId: user.id,
        when: "NEW.revoked_reason = 'PASSWORD_RESET'",
      },
      async (gate) => {
        // The reset holds S and has written the new hash; it parks in its revoke-all.
        const resetting = gate.track(resetPassword(link, NEW_PASSWORD));
        const resetPid = await waiterOn(gate.pid, resetting);
        expect(resetPid, 'the reset never parked in its revoke-all').toBeDefined();
        // The old hash is still the committed one, so bcrypt passes before the login reaches S.
        const loggingIn = gate.track(loginUser({ email: user.email, password: OLD_PASSWORD }));
        loginWaited = await waiterOn(resetPid!, loggingIn);
        await gate.open();
        [reset, login] = await Promise.all([resetting, loggingIn]);
      },
    );

    valueOf(reset);
    expect(asRefusal(login)).toEqual({ message: 'Invalid email or password', details: undefined });
    const rows = await tokensOf(user.id);
    expect(rows.map((r) => ({ tokenHash: r.tokenHash, revokedReason: r.revokedReason }))).toEqual([
      { tokenHash: sha256(seeded.rawToken), revokedReason: 'PASSWORD_RESET' },
    ]);
    expect(loginWaited, 'the login never queued behind the reset').toBeDefined();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'login', outcome: 'credential_changed', userId: user.id }),
      expect.any(String),
    );
  });

  it('finishes 12 concurrent rotations of one user, more than the pool holds, without starving the S holder (F11)', async () => {
    // Kills: a query on db instead of tx while holding S. The holder then waits for a pool
    // connection, and every connection belongs to a rotation queued on the holder's S.
    expect(pool.options.max).toBeLessThan(12);
    const user = await makeUser();
    const tokens: Array<{ rawToken: string }> = [];
    for (let i = 0; i < 12; i++) tokens.push(await createRefreshToken(user.id, db));

    const rotations = tokens.map((t) => settle(rotateRefreshToken(t.rawToken)));
    let results: Array<Settled<AuthResult>>;
    try {
      results = await within(Promise.all(rotations), 10_000, '12 concurrent rotations');
    } catch (err) {
      // Starved: break the hang from outside the pool, so the rest of the file can still run.
      await cancelSessionLockWaits(user.id);
      await within(Promise.all(rotations), 10_000, 'rotations after the rescue').catch(noop);
      throw err;
    }

    expect(results.filter((r) => !r.ok)).toEqual([]);
    for (const [i, result] of results.entries()) {
      const successor = await rowOf(valueOf(result).refreshToken);
      expect(successor.revokedAt).toBeNull();
      expect(successor.familyId).toBe((await rowOf(tokens[i]!.rawToken)).familyId);
    }
    expect(await liveOf(user.id)).toHaveLength(12);
  });
});

interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}
const journal = JSON.parse(
  fs.readFileSync(path.join(MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
) as { entries: JournalEntry[] } & Record<string, unknown>;
function journalEntry(tag: string): JournalEntry {
  const entry = journal.entries.find((e) => e.tag === tag);
  if (!entry) throw new Error(`${tag} is not in the journal`);
  return entry;
}
const ENTRY_0015 = journalEntry('0015_report_reviewed_notification');
const ENTRY_0016 = journalEntry('0016_logout_session_family');
const migrationSql = (tag: string) =>
  fs.readFileSync(path.join(MIGRATIONS, `${tag}.sql`)).toString();
/** drizzle's migrator records sha256 of the whole .sql file. */
const hashOf = (tag: string) => createHash('sha256').update(migrationSql(tag)).digest('hex');

/** A migrations folder holding the journal up to and including `last`, so later files can't join in. */
async function withFolderUpTo(last: JournalEntry, fn: (folder: string) => Promise<void>) {
  const subset = { ...journal, entries: journal.entries.filter((e) => e.idx <= last.idx) };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), `realdb-upto-${last.idx}-`));
  try {
    fs.mkdirSync(path.join(folder, 'meta'));
    fs.writeFileSync(path.join(folder, 'meta', '_journal.json'), JSON.stringify(subset));
    for (const e of subset.entries) {
      fs.copyFileSync(path.join(MIGRATIONS, `${e.tag}.sql`), path.join(folder, `${e.tag}.sql`));
    }
    await fn(folder);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

/** A fresh, empty database in the same server (name derived from the lane's, so it contains "test"). */
async function withScratchDatabase(label: string, fn: (scratch: Pool) => Promise<void>) {
  const { rows } = await pool.query<{ name: string }>('SELECT current_database() AS name');
  const name = `${rows[0]!.name}_${label}_${randomUUID().slice(0, 8)}`;
  await pool.query(`CREATE DATABASE "${name}"`);
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${name}`;
  const scratch = new Pool({ connectionString: url.toString(), max: 2 });
  try {
    await fn(scratch);
  } finally {
    await scratch.end();
    await pool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  }
}

const migrateUpTo = (scratch: Pool, last: JournalEntry) =>
  withFolderUpTo(last, (folder) => migrate(drizzle(scratch), { migrationsFolder: folder }));

const migrationRows = async (target: Pool) =>
  (
    await target.query<{ n: number; xacts: number }>(
      'SELECT count(*)::int AS n, count(DISTINCT xmin::text)::int AS xacts FROM drizzle.__drizzle_migrations',
    )
  ).rows[0];

const recordedHash = async (target: Pool, entry: JournalEntry) =>
  (
    await target.query<{ hash: string }>(
      'SELECT hash FROM drizzle.__drizzle_migrations WHERE created_at = $1',
      [entry.when],
    )
  ).rows.map((r) => r.hash);

const familyColumn = async (target: Pool) =>
  (
    await target.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'refresh_tokens' AND column_name = 'family_id'`,
    )
  ).rows;
const FAMILY_COLUMN = [
  { data_type: 'uuid', is_nullable: 'NO', column_default: 'gen_random_uuid()' },
];

const familyIndex = async (target: Pool) =>
  (
    await target.query(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_refresh_tokens_family'",
    )
  ).rows;
const FAMILY_INDEX = [
  {
    indexdef:
      'CREATE INDEX idx_refresh_tokens_family ON public.refresh_tokens USING btree (family_id)',
  },
];

const familyCounts = async (target: Pool) =>
  (
    await target.query<{ n: number; with_family: number; families: number }>(
      'SELECT count(*)::int AS n, count(family_id)::int AS with_family, ' +
        'count(DISTINCT family_id)::int AS families FROM refresh_tokens',
    )
  ).rows[0];

/** 200 users with five sessions each: live, ROTATED, LOGOUT, legacy (revoked, NULL reason), PASSWORD_RESET. */
async function seedSessions(target: Pool): Promise<void> {
  await target.query(`
    WITH u AS (
      INSERT INTO users (email, display_name)
      SELECT 'm16-' || g || '@example.test', 'm16-' || g FROM generate_series(1, 200) g
      RETURNING id)
    INSERT INTO refresh_tokens (user_id, token_hash, expires_at, revoked_at, revoked_reason)
    SELECT u.id, md5(u.id::text || s), now() + interval '7 days',
           CASE WHEN s > 1 THEN now() END,
           (ARRAY[NULL, 'ROTATED', 'LOGOUT', NULL, 'PASSWORD_RESET'])[s]
    FROM u, generate_series(1, 5) s
  `);
}

/** An insert written the way old code writes it, naming no family_id. */
async function insertWithoutFamily(target: Pool): Promise<void> {
  await target.query(
    "INSERT INTO refresh_tokens (user_id, token_hash, expires_at) SELECT id, 'm16-new', now() + interval '7 days' " +
      'FROM users ORDER BY email LIMIT 1',
  );
}

describe('migration 0016 (F8)', () => {
  // Kills (all three): a constant DEFAULT in place of gen_random_uuid() (every existing row lands in
  // one family, and the edited file no longer matches the hash the lane database recorded).
  it('applies in one batch with every earlier migration on an empty database, and the lane runs this file (F8)', async () => {
    await withScratchDatabase('m16batch', async (scratch) => {
      await migrate(drizzle(scratch), { migrationsFolder: MIGRATIONS });
      // One inserting transaction for every row: the migrator ran the whole batch in one transaction.
      expect(await migrationRows(scratch)).toEqual({ n: journal.entries.length, xacts: 1 });
      expect(await recordedHash(scratch, ENTRY_0016)).toEqual([hashOf(ENTRY_0016.tag)]);
      expect(await familyColumn(scratch)).toEqual(FAMILY_COLUMN);
      expect(await familyIndex(scratch)).toEqual(FAMILY_INDEX);
    });

    // The lane's own database was migrated from this exact 0016 file.
    expect(await recordedHash(pool, ENTRY_0016)).toEqual([hashOf(ENTRY_0016.tag)]);
  });

  it('applies alone on a populated 0015 database: every existing row gets its own family, and old-style inserts still work (F8)', async () => {
    await withScratchDatabase('m16alone', async (scratch) => {
      await migrateUpTo(scratch, ENTRY_0015);
      expect(await migrationRows(scratch)).toEqual({ n: ENTRY_0015.idx + 1, xacts: 1 });
      await seedSessions(scratch);

      await migrateUpTo(scratch, ENTRY_0016);
      expect(await migrationRows(scratch)).toEqual({ n: ENTRY_0016.idx + 1, xacts: 2 });
      // 0016's row is the only one written by its transaction.
      const {
        rows: [alone],
      } = await scratch.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations ' +
          'WHERE xmin = (SELECT xmin FROM drizzle.__drizzle_migrations WHERE created_at = $1)',
        [ENTRY_0016.when],
      );
      expect(alone?.n).toBe(1);

      // The DEFAULT is volatile, so the rewrite evaluated it once per existing row.
      expect(await familyCounts(scratch)).toEqual({ n: 1000, with_family: 1000, families: 1000 });
      expect(await familyColumn(scratch)).toEqual(FAMILY_COLUMN);
      expect(await familyIndex(scratch)).toEqual(FAMILY_INDEX);

      await insertWithoutFamily(scratch);
      expect(await familyCounts(scratch)).toEqual({ n: 1001, with_family: 1001, families: 1001 });
    });
  });

  it('rolls back with the statements its header gives, and applies again afterwards (F8)', async () => {
    // Kills: a header rollback that leaves the column or the index behind.
    const text = migrationSql(ENTRY_0016.tag);
    const header = text.split('\n').find((line) => line.startsWith('-- Reversible:'));
    expect(header, '0016 names no rollback in its header').toBeDefined();
    // The header writes it as a sentence, so its closing period isn't SQL.
    const down = header!.slice('-- Reversible:'.length).trim().replace(/\.$/, '');

    await withScratchDatabase('m16down', async (scratch) => {
      await migrateUpTo(scratch, ENTRY_0016);
      await seedSessions(scratch);

      await scratch.query(down);
      expect(await familyColumn(scratch)).toEqual([]);
      expect(await familyIndex(scratch)).toEqual([]);
      // Old code runs on the rolled-back table.
      await insertWithoutFamily(scratch);

      // Up again, statement by statement as drizzle runs them.
      for (const statement of text.split('--> statement-breakpoint')) {
        await scratch.query(statement);
      }
      expect(await familyColumn(scratch)).toEqual(FAMILY_COLUMN);
      expect(await familyIndex(scratch)).toEqual(FAMILY_INDEX);
      expect(await familyCounts(scratch)).toEqual({ n: 1001, with_family: 1001, families: 1001 });
    });
  });
});
