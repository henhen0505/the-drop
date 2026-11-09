import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq, inArray, or } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { communitySubmissions } from '../../src/db/schema/submissions';
import { users } from '../../src/db/schema/users';
import { updateUserRole } from '../../src/modules/admin/admin-user.service';
import { getPromoterVetting, setUserRole } from '../../src/modules/users/role.service';
import { ConflictError, ForbiddenError } from '../../src/utils/errors';
import { isCheckViolation } from '../../src/utils/pg-error';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). setUserRole's `... limit $n for update`,
// the audit insert's FK lock on the actor row, the transaction boundary and 40P01 are only ever generated as
// text by the unit tests; these run them for real. Every row is created here and deleted afterwards.

const userIds: string[] = [];

async function makeUser(
  role: 'USER' | 'PROMOTER' | 'ADMIN',
  overrides: Partial<typeof users.$inferInsert> = {},
): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(users)
    .values({
      email: `realdb-${tag}@example.test`,
      displayName: `realdb-user-${tag}`,
      role,
      ...overrides,
    })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert returned no row');
  userIds.push(row.id);
  return row.id;
}

async function userRow(id: string) {
  const [row] = await db.select().from(users).where(eq(users.id, id));
  if (!row) throw new Error('user vanished');
  return row;
}

async function auditRows(targetId: string) {
  return db.select().from(adminAuditLog).where(eq(adminAuditLog.targetId, targetId));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Tracks whether a promise has settled, so a test can prove another call is still blocked. */
function track<T>(promise: Promise<T>): { settled: () => boolean; promise: Promise<T> } {
  let done = false;
  const wrapped = promise.finally(() => {
    done = true;
  });
  // Avoid an unhandled rejection if the test fails before it awaits the promise.
  wrapped.catch(() => undefined);
  return { settled: () => done, promise: wrapped };
}

afterEach(async () => {
  const ids = userIds.splice(0);
  if (ids.length === 0) return;
  await db
    .delete(adminAuditLog)
    .where(or(inArray(adminAuditLog.adminId, ids), inArray(adminAuditLog.targetId, ids)));
  await db.delete(communitySubmissions).where(inArray(communitySubmissions.submitterId, ids));
  await db.delete(users).where(inArray(users.id, ids));
});

afterAll(async () => {
  await pool.end();
});

describe('setUserRole against real Postgres', () => {
  it('serializes two PUTs on the same target: the second blocks, then sees the commit and writes nothing', async () => {
    const admin = await makeUser('ADMIN');
    const target = await makeUser('USER');

    let firstHasLock!: () => void;
    const locked = new Promise<void>((resolve) => {
      firstHasLock = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = track(
      db.transaction(async (tx) => {
        const result = await setUserRole(tx, admin, target, 'PROMOTER', { reason: 'first' });
        firstHasLock();
        await gate; // hold the row lock until the test lets go
        return result;
      }),
    );
    await locked;

    const second = track(
      db.transaction((tx) => setUserRole(tx, admin, target, 'PROMOTER', { reason: 'second' })),
    );
    await sleep(500);
    expect(second.settled()).toBe(false); // blocked on the target's FOR UPDATE

    release();
    expect(await first.promise).toEqual({ changed: true });
    expect(await second.promise).toEqual({ changed: false });

    const row = await userRow(target);
    expect(row.role).toBe('PROMOTER');
    expect(row.roleChangedAt).not.toBeNull();
    const audit = await auditRows(target);
    expect(audit).toHaveLength(1);
    expect(audit[0]?.details).toMatchObject({ from: 'USER', to: 'PROMOTER', reason: 'first' });
  });

  it('is atomic: when the audit insert fails, the role and role_changed_at are unchanged', async () => {
    const admin = await makeUser('ADMIN');
    const target = await makeUser('USER');

    // NOT VALID still checks every new row, and skips scanning existing ones.
    await pool.query(
      'ALTER TABLE admin_audit_log ADD CONSTRAINT tmp_realdb_no_change_role ' +
        "CHECK (action <> 'change_role') NOT VALID",
    );
    try {
      const err = await db
        .transaction((tx) => setUserRole(tx, admin, target, 'PROMOTER', {}))
        .catch((e: unknown) => e);
      expect(isCheckViolation(err)).toBe(true);
    } finally {
      await pool.query(
        'ALTER TABLE admin_audit_log DROP CONSTRAINT IF EXISTS tmp_realdb_no_change_role',
      );
    }

    const row = await userRow(target);
    expect(row.role).toBe('USER');
    expect(row.roleChangedAt).toBeNull();
    expect(await auditRows(target)).toHaveLength(0);
  });

  it('maps a real 40P01 to a 409 ConflictError, never a 500', async () => {
    const admin = await makeUser('ADMIN');
    const target = await makeUser('USER');

    // The audit insert's FK takes FOR KEY SHARE on the actor's row. A second session holding FOR UPDATE on
    // the actor, then asking for the target that setUserRole already holds, closes a real lock cycle.
    // The backend whose deadlock_timeout expires first runs the detector and aborts itself. The raw
    // session gets 30s and updateUserRole's pooled session keeps the default 1s, so updateUserRole is
    // the victim provided the cycle closes within that 1s; the poll below closes it in milliseconds.
    // Postgres checks only once per wait, so a missed window shows up as a 55P03 from the raw session's
    // lock_timeout and a failed test, never a false pass.
    // SET deadlock_timeout needs a superuser; CI's service connects as POSTGRES_USER=test, which is one,
    // and a throwaway container's default user is too.
    // If it is not, the SET throws and the test fails loudly rather than silently relying on timing.
    const other = await pool.connect();
    let otherPending: Promise<unknown> | undefined;
    try {
      await other.query('BEGIN');
      await other.query("SET LOCAL lock_timeout = '8s'"); // hang guard
      await other.query("SET LOCAL deadlock_timeout = '30s'");
      const {
        rows: [self],
      } = await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
      if (!self) throw new Error('no backend pid');
      await other.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [admin]);

      const call = track(updateUserRole(admin, target, { role: 'PROMOTER' }));
      // Wait until updateUserRole is blocked behind the raw session (it holds the target by then).
      const deadline = Date.now() + 8000;
      for (;;) {
        const { rows } = await pool.query<{ waiting: number }>(
          'SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE $1 = ANY (pg_blocking_pids(pid))',
          [self.pid],
        );
        if ((rows[0]?.waiting ?? 0) > 0) break;
        if (Date.now() > deadline) throw new Error('updateUserRole never blocked on the admin row');
        await sleep(25);
      }
      expect(call.settled()).toBe(false);

      otherPending = other.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [target]);
      otherPending.catch(() => undefined);

      const err = await call.promise.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).message).toMatch(/retry/);
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      await otherPending?.catch(() => undefined);
      other.release();
    }

    // The victim rolled back completely.
    const row = await userRow(target);
    expect(row.role).toBe('USER');
    expect(row.roleChangedAt).toBeNull();
    expect(await auditRows(target)).toHaveLength(0);
  });

  it('403s two admins who target each other, and changes nothing', async () => {
    const a = await makeUser('ADMIN');
    const b = await makeUser('ADMIN');

    const results = await Promise.allSettled([
      db.transaction((tx) => setUserRole(tx, a, b, 'USER', {})),
      db.transaction((tx) => setUserRole(tx, b, a, 'USER', {})),
    ]);

    for (const result of results) {
      expect(result.status).toBe('rejected');
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(ForbiddenError);
    }
    expect((await userRow(a)).role).toBe('ADMIN');
    expect((await userRow(b)).role).toBe('ADMIN');
    expect(await auditRows(a)).toHaveLength(0);
    expect(await auditRows(b)).toHaveLength(0);
  });

  it('403s self-change written with an upper-case uuid', async () => {
    const admin = await makeUser('ADMIN');

    await expect(
      db.transaction((tx) => setUserRole(tx, admin, admin.toUpperCase(), 'USER', {})),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect((await userRow(admin)).role).toBe('ADMIN');
  });
});

describe('getPromoterVetting against real Postgres', () => {
  it('counts only admin-reviewed APPROVED/MERGED submissions created since role_changed_at', async () => {
    const admin = await makeUser('ADMIN');
    const roleChangedAt = new Date('2026-06-01T00:00:00Z');
    const promoter = await makeUser('PROMOTER', { roleChangedAt });

    const submission = (
      createdAt: string,
      status: 'APPROVED' | 'PENDING' | 'REJECTED',
      reviewedBy: string | null,
    ) => ({
      submitterId: promoter,
      eventTitle: `realdb-submission-${randomUUID()}`,
      eventStartsAt: new Date('2030-01-01T02:00:00Z'),
      status,
      reviewedBy,
      createdAt: new Date(createdAt),
    });
    await db.insert(communitySubmissions).values([
      submission('2026-05-01T00:00:00Z', 'APPROVED', admin), // before the promotion
      submission('2026-05-15T00:00:00Z', 'APPROVED', admin), // before the promotion
      submission('2026-06-02T00:00:00Z', 'APPROVED', admin), // counts
      submission('2026-06-03T00:00:00Z', 'APPROVED', null), // never reviewed by an admin
      submission('2026-06-04T00:00:00Z', 'PENDING', null),
      submission('2026-06-05T00:00:00Z', 'REJECTED', admin),
    ]);

    expect(await getPromoterVetting(db, { userId: promoter, roleChangedAt })).toMatchObject({
      approvedSincePromotion: 1,
      vetted: false,
    });
    // NULL role_changed_at keeps the all-history count (a promoter set by SQL).
    expect(await getPromoterVetting(db, { userId: promoter, roleChangedAt: null })).toMatchObject({
      approvedSincePromotion: 3,
      vetted: true,
    });
  });
});
