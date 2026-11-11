import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq, inArray, or, sql } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { promoterApplications } from '../../src/db/schema/promoter-applications';
import { users } from '../../src/db/schema/users';
import { reviewPromoterApplication } from '../../src/modules/admin/promoter-application-review.service';
import { DIRECT_GRANT_NOTE, setUserRole } from '../../src/modules/users/role.service';
import { ConflictError } from '../../src/utils/errors';
import { pgErrorCode } from '../../src/utils/pg-error';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). Covers migration 0012's constraints
// and the lock order between a direct role grant and an application review, which the unit tests only
// see as recorded query text. Every row is created here and deleted afterwards.

const userIds: string[] = [];

async function makeUser(role: 'USER' | 'PROMOTER' | 'ADMIN'): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(users)
    .values({ email: `realdb-${tag}@example.test`, displayName: `realdb-user-${tag}`, role })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert returned no row');
  userIds.push(row.id);
  return row.id;
}

async function makeApplication(userId: string): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(promoterApplications)
    .values({
      userId,
      organizationName: `realdb-org-${tag}`,
      websiteUrl: `https://realdb.example/${tag}`,
    })
    .returning({ id: promoterApplications.id });
  if (!row) throw new Error('application insert returned no row');
  return row.id;
}

async function userRow(id: string) {
  const [row] = await db.select().from(users).where(eq(users.id, id));
  if (!row) throw new Error('user vanished');
  return row;
}

async function applicationRow(id: string) {
  const [row] = await db.select().from(promoterApplications).where(eq(promoterApplications.id, id));
  if (!row) throw new Error('application vanished');
  return row;
}

async function auditRows(targetId: string) {
  return db.select().from(adminAuditLog).where(eq(adminAuditLog.targetId, targetId));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Rejects if the promise has not settled within ms, so a failed test cannot hang on a gate. */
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

/** Polls (bounded at 5 s, no fixed sleeps) until at least `count` backends are waiting on a lock. */
async function waitForBlocked(count: number): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const { rows } = await pool.query<{ waiting: number }>(
      'SELECT count(*)::int AS waiting FROM pg_stat_activity ' +
        'WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0',
    );
    if ((rows[0]?.waiting ?? 0) >= count) return;
    if (Date.now() > deadline) throw new Error(`fewer than ${count} backends ever blocked`);
    await sleep(25);
  }
}

/** True when nobody holds a row lock on the application. Fails fast instead of waiting. */
async function applicationIsUnlocked(id: string): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'"); // hang guard
    await client.query('SELECT id FROM promoter_applications WHERE id = $1 FOR UPDATE NOWAIT', [
      id,
    ]);
    return true;
  } catch (err) {
    if (pgErrorCode(err) === '55P03') return false;
    throw err;
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release(true);
  }
}

/** Holds FOR UPDATE on a users row from a raw connection until `release` is called. */
async function holdUserLock(userId: string) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '8s'"); // hang guard
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release(true);
    throw err;
  }
  let done = false;
  const finish = async (statement: 'COMMIT' | 'ROLLBACK') => {
    if (done) return;
    done = true;
    try {
      await client.query(statement);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release(true);
    }
  };
  return {
    release: () => finish('COMMIT'),
    abandon: () => finish('ROLLBACK').catch(() => undefined),
  };
}

afterEach(async () => {
  const ids = userIds.splice(0);
  if (ids.length === 0) return;
  await db
    .delete(adminAuditLog)
    .where(or(inArray(adminAuditLog.adminId, ids), inArray(adminAuditLog.targetId, ids)));
  await db.delete(promoterApplications).where(inArray(promoterApplications.userId, ids));
  await db.delete(users).where(inArray(users.id, ids));
});

afterAll(async () => {
  await pool.end();
});

describe('migration 0012 constraints', () => {
  const insert = (userId: string, columns: string, values: unknown[]) =>
    pool
      .query(
        `INSERT INTO promoter_applications (user_id, organization_name, ${columns}) ` +
          `VALUES ($1, 'realdb-org', ${values.map((_, i) => `$${i + 2}`).join(', ')})`,
        [userId, ...values],
      )
      .then(() => undefined)
      .catch((e: unknown) => e as { code?: string; constraint?: string });

  it('allows one PENDING row per user, rejects a second, and allows it again once the first is closed', async () => {
    const user = await makeUser('USER');
    const link = 'https://realdb.example/';

    expect(await insert(user, 'website_url', [link])).toBeUndefined();
    const dup = await insert(user, 'website_url', [link]);
    expect(pgErrorCode(dup)).toBe('23505');
    expect(dup).toMatchObject({ constraint: 'uq_promoter_applications_pending' });

    await pool.query(
      "UPDATE promoter_applications SET status = 'REJECTED', reviewed_at = now() WHERE user_id = $1",
      [user],
    );
    expect(await insert(user, 'website_url', [link])).toBeUndefined();
  });

  it('rejects a non-PENDING row without reviewed_at, and a PENDING row with one', async () => {
    const user = await makeUser('USER');
    const link = 'https://realdb.example/';

    const noTime = await insert(user, 'website_url, status', [link, 'REJECTED']);
    expect(pgErrorCode(noTime)).toBe('23514');
    expect(noTime).toMatchObject({ constraint: 'chk_promoter_applications_review' });

    const early = await insert(user, 'website_url, reviewed_at', [link, new Date()]);
    expect(pgErrorCode(early)).toBe('23514');
    expect(early).toMatchObject({ constraint: 'chk_promoter_applications_review' });
  });

  it('rejects a row with neither website nor social link', async () => {
    const user = await makeUser('USER');
    const err = await insert(user, 'message', ['hello']);
    expect(pgErrorCode(err)).toBe('23514');
    expect(err).toMatchObject({ constraint: 'chk_promoter_applications_link' });
  });

  it('bumps updated_at on update through the trigger', async () => {
    const user = await makeUser('USER');
    const id = await makeApplication(user);
    await pool.query("UPDATE promoter_applications SET updated_at = '2020-01-01' WHERE id = $1", [
      id,
    ]);
    await pool.query('UPDATE promoter_applications SET message = $2 WHERE id = $1', [id, 'edit']);
    expect((await applicationRow(id)).updatedAt.getFullYear()).toBeGreaterThan(2020);
  });
});

describe('application review against real Postgres', () => {
  it('approves end to end: role, role_changed_at, application outcome and both audit rows', async () => {
    const admin = await makeUser('ADMIN');
    const applicant = await makeUser('USER');
    const applicationId = await makeApplication(applicant);

    const view = await reviewPromoterApplication(applicationId, admin, {
      status: 'APPROVED',
      reviewNotes: 'Welcome aboard',
    });

    expect(view).toMatchObject({ status: 'APPROVED', reviewedBy: { id: admin } });
    const user = await userRow(applicant);
    expect(user.role).toBe('PROMOTER');
    expect(user.roleChangedAt).not.toBeNull();
    const application = await applicationRow(applicationId);
    expect(application).toMatchObject({
      status: 'APPROVED',
      reviewedBy: admin,
      reviewNotes: 'Welcome aboard',
    });
    expect(application.reviewedAt).not.toBeNull();

    const roleAudit = await auditRows(applicant);
    expect(roleAudit).toHaveLength(1);
    expect(roleAudit[0]).toMatchObject({ action: 'change_role', adminId: admin });
    expect(roleAudit[0]?.details).toMatchObject({
      from: 'USER',
      to: 'PROMOTER',
      applicationId,
    });
    const reviewAudit = await auditRows(applicationId);
    expect(reviewAudit).toHaveLength(1);
    expect(reviewAudit[0]).toMatchObject({
      action: 'promoter_application_approved',
      adminId: admin,
    });
    // Exactly one approval row, and not the direct-grant one: the auto-close is skipped on this path.
    expect(reviewAudit[0]?.details).not.toHaveProperty('directGrant');
  });

  it('a direct grant closes the pending application and satisfies the review CHECK', async () => {
    const admin = await makeUser('ADMIN');
    const applicant = await makeUser('USER');
    const applicationId = await makeApplication(applicant);

    await expect(
      db.transaction((tx) => setUserRole(tx, admin, applicant, 'PROMOTER', {})),
    ).resolves.toEqual({ changed: true });

    const application = await applicationRow(applicationId);
    expect(application).toMatchObject({
      status: 'APPROVED',
      reviewedBy: admin,
      reviewNotes: DIRECT_GRANT_NOTE,
    });
    expect(application.reviewedAt).not.toBeNull();
    expect((await userRow(applicant)).role).toBe('PROMOTER');
    expect(await auditRows(applicant)).toHaveLength(1); // the change_role row
    const closeAudit = await auditRows(applicationId);
    expect(closeAudit).toHaveLength(1);
    expect(closeAudit[0]).toMatchObject({
      action: 'promoter_application_approved',
      adminId: admin,
    });
    expect(closeAudit[0]?.details).toMatchObject({ userId: applicant, directGrant: true });
  });

  it('direct grant vs review: the grant takes the user lock, the review waits without holding the application, then gets 409', async () => {
    const admin = await makeUser('ADMIN');
    const applicant = await makeUser('USER');
    const applicationId = await makeApplication(applicant);

    let locked!: () => void;
    const hasUserLock = new Promise<void>((resolve) => (locked = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    // The grant locks the users row, then waits at the gate before setUserRole and its auto-close run.
    const grant = db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '8s'`); // hang guard
      await tx.select({ id: users.id }).from(users).where(eq(users.id, applicant)).for('update');
      locked();
      await within(gate, 10_000, 'gate');
      return setUserRole(tx, admin, applicant, 'PROMOTER', {});
    });
    grant.catch(() => undefined);

    let review: Promise<unknown> | undefined;
    try {
      await within(hasUserLock, 5000, 'grant user lock');
      review = reviewPromoterApplication(applicationId, admin, {
        status: 'APPROVED',
        reviewNotes: 'from review',
      });
      review.catch(() => undefined);
      await waitForBlocked(1);

      // Lock order: the review is queued behind the users row and must not hold the application yet.
      expect(await applicationIsUnlocked(applicationId)).toBe(true);
    } finally {
      release();
      await Promise.allSettled([grant, review]);
    }

    expect(await within(grant, 10_000, 'grant')).toEqual({ changed: true });
    const err = await within(review!, 10_000, 'review').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError); // the re-check, not the deadlock mapping
    expect((err as ConflictError).message).not.toMatch(/retry/);

    const application = await applicationRow(applicationId);
    expect(application).toMatchObject({ status: 'APPROVED', reviewNotes: DIRECT_GRANT_NOTE });
    expect(await auditRows(applicationId)).toHaveLength(1); // the grant's auto-close row; the review wrote none
    expect(await auditRows(applicant)).toHaveLength(1);
  });

  it('review vs direct grant: the review wins and the grant becomes a no-op', async () => {
    const admin = await makeUser('ADMIN');
    const applicant = await makeUser('USER');
    const applicationId = await makeApplication(applicant);

    const holder = await holdUserLock(applicant);
    let review: Promise<unknown> | undefined;
    let grant: Promise<{ changed: boolean }> | undefined;
    try {
      review = reviewPromoterApplication(applicationId, admin, {
        status: 'APPROVED',
        reviewNotes: 'from review',
      });
      review.catch(() => undefined);
      await waitForBlocked(1); // the review is first in the queue
      grant = db.transaction((tx) => setUserRole(tx, admin, applicant, 'PROMOTER', {}));
      grant.catch(() => undefined);
      await waitForBlocked(2);
    } finally {
      await holder.release();
      await Promise.allSettled([review, grant]);
    }

    await within(review!, 10_000, 'review');
    expect(await within(grant!, 10_000, 'grant')).toEqual({ changed: false });

    expect(await applicationRow(applicationId)).toMatchObject({
      status: 'APPROVED',
      reviewNotes: 'from review',
    });
    expect(await auditRows(applicant)).toHaveLength(1);
    expect(await auditRows(applicationId)).toHaveLength(1);
  });

  it('two admins reviewing the same application: one wins, the other gets 409, one review audit row', async () => {
    const adminA = await makeUser('ADMIN');
    const adminB = await makeUser('ADMIN');
    const applicant = await makeUser('USER');
    const applicationId = await makeApplication(applicant);

    const holder = await holdUserLock(applicant);
    let first: Promise<unknown> | undefined;
    let second: Promise<unknown> | undefined;
    let settled: PromiseSettledResult<unknown>[];
    try {
      first = reviewPromoterApplication(applicationId, adminA, { status: 'APPROVED' });
      first.catch(() => undefined);
      await waitForBlocked(1);
      second = reviewPromoterApplication(applicationId, adminB, { status: 'REJECTED' });
      second.catch(() => undefined);
      await waitForBlocked(2);
      await holder.release();
      settled = await within(Promise.allSettled([first, second]), 10_000, 'reviews');
    } finally {
      await holder.abandon(); // no-op after a successful release
      await Promise.allSettled([first, second]);
    }

    const winners = settled.flatMap((r, i) => (r.status === 'fulfilled' ? [i] : []));
    expect(winners).toHaveLength(1);
    const loser = settled[1 - winners[0]!] as PromiseRejectedResult;
    expect(loser.reason).toBeInstanceOf(ConflictError);
    expect((loser.reason as ConflictError).message).not.toMatch(/retry/);

    const winnerAdmin = winners[0] === 0 ? adminA : adminB;
    const winnerAction =
      winners[0] === 0 ? 'promoter_application_approved' : 'promoter_application_rejected';
    expect((await applicationRow(applicationId)).reviewedBy).toBe(winnerAdmin);
    const audit = await auditRows(applicationId);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: winnerAction, adminId: winnerAdmin });
  });

  it('review locks the application row itself: a writer holding only that row forces the re-check', async () => {
    const admin = await makeUser('ADMIN');
    const applicant = await makeUser('USER');
    const applicationId = await makeApplication(applicant);

    // Holds the application row alone, never the users row, like a future writer that skips the user lock.
    const client = await pool.connect();
    let review: Promise<unknown> | undefined;
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL lock_timeout = '8s'"); // hang guard
      await client.query('SELECT id FROM promoter_applications WHERE id = $1 FOR UPDATE', [
        applicationId,
      ]);
      review = reviewPromoterApplication(applicationId, admin, { status: 'APPROVED' });
      review.catch(() => undefined);
      await waitForBlocked(1);
      await client.query(
        "UPDATE promoter_applications SET status = 'REJECTED', reviewed_at = now() WHERE id = $1",
        [applicationId],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release(true);
      await Promise.allSettled([review]);
    }

    const err = await within(review!, 10_000, 'review').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).message).not.toMatch(/retry/);
    expect((await userRow(applicant)).role).toBe('USER');
    expect(await applicationRow(applicationId)).toMatchObject({ status: 'REJECTED' });
    expect(await auditRows(applicationId)).toHaveLength(0);
    expect(await auditRows(applicant)).toHaveLength(0);
  });
});
