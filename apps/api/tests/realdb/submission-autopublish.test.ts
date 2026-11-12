import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, inArray, or, sql } from 'drizzle-orm';
import { config } from '../../src/config/index';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { events } from '../../src/db/schema/events';
import { eventSources, incomingEvents } from '../../src/db/schema/event-sources';
import { communitySubmissions } from '../../src/db/schema/submissions';
import { users } from '../../src/db/schema/users';
import { venues } from '../../src/db/schema/venues';
import { setUserRole } from '../../src/modules/users/role.service';
import { createSubmission } from '../../src/modules/submissions/submission.service';
import { UnauthorizedError, ValidationError } from '../../src/utils/errors';
import { pgErrorCode } from '../../src/utils/pg-error';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). createSubmission's users FOR SHARE read,
// its place in the lock order next to the dedup advisory lock, and the real dedup conversion are only ever
// recorded as calls by the unit tests; these run them for real. Every row is created here and deleted
// afterwards. The vetting threshold is read from config, so these tests follow PROMOTER_AUTO_PUBLISH_AFTER.

// dedup/lock.ts keeps this key private; it must match DEDUP_LOCK_KEY there.
const DEDUP_LOCK_KEY = 7_331_001;
const THRESHOLD = config.submissions.promoterAutoPublishAfter;

const userIds: string[] = [];
const venueIds: string[] = [];

beforeAll(() => {
  if (THRESHOLD < 1) throw new Error('these tests need PROMOTER_AUTO_PUBLISH_AFTER >= 1');
});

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

async function makeVenue(): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(venues)
    .values({ name: `Realdb Venue ${tag}`, slug: `realdb-sa-${tag}`, city: `Realdb City ${tag}` })
    .returning({ id: venues.id });
  if (!row) throw new Error('venue insert returned no row');
  venueIds.push(row.id);
  return row.id;
}

function submitAt(userId: string, venueId: string) {
  return createSubmission(userId, {
    eventTitle: `realdb-rave-${randomUUID()}`,
    eventStartsAt: new Date('2030-06-01T02:00:00Z'),
    venueId,
    artistNames: [],
  });
}

/** Admin-approved history rows, created at the given time. */
async function seedApproved(
  submitterId: string,
  reviewedBy: string,
  createdAt: Date,
  count: number,
): Promise<void> {
  const rows = Array.from({ length: count }, () => ({
    submitterId,
    eventTitle: `realdb-seed-${randomUUID()}`,
    eventStartsAt: new Date('2030-01-01T02:00:00Z'),
    status: 'APPROVED' as const,
    reviewedBy,
    createdAt,
  }));
  await db.insert(communitySubmissions).values(rows);
}

function submit(userId: string) {
  return createSubmission(userId, {
    eventTitle: `realdb-rave-${randomUUID()}`,
    eventStartsAt: new Date('2030-06-01T02:00:00Z'),
    venueNameRaw: 'Realdb Warehouse',
    artistNames: [],
  });
}

async function roleRow(id: string) {
  const [row] = await db.select().from(users).where(eq(users.id, id));
  if (!row) throw new Error('user vanished');
  return row;
}

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Polls (bounded at ~5s) until a backend is blocked by `blockerPid`; returns that pid.
 * A watched promise that rejects first fails the poll instead of letting it time out.
 */
async function waitForWaiter(
  blockerPid: number,
  what: string,
  watch: Promise<unknown>[],
): Promise<number> {
  let failure: { err: unknown } | undefined;
  for (const p of watch) p.catch((err: unknown) => (failure ??= { err }));
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (failure) throw failure.err;
    const res = await pool.query(
      'select pid::int as pid from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))',
      [blockerPid],
    );
    const row = res.rows[0] as { pid: number } | undefined;
    if (row) return row.pid;
    await sleep(25);
  }
  throw new Error(`${what} never blocked within 5s`);
}

afterEach(async () => {
  const ids = userIds.splice(0);
  const venueIdList = venueIds.splice(0);
  if (ids.length === 0 && venueIdList.length === 0) return;
  const subs = (
    await db
      .select({ id: communitySubmissions.id })
      .from(communitySubmissions)
      .where(inArray(communitySubmissions.submitterId, ids))
  ).map((r) => r.id);
  if (subs.length > 0) {
    const eventIds = (
      await db
        .select({ id: eventSources.eventId })
        .from(eventSources)
        .where(
          and(eq(eventSources.sourceType, 'COMMUNITY'), inArray(eventSources.externalId, subs)),
        )
    ).map((r) => r.id);
    // incoming_events.matched_event_id has no cascade, so those go before the events.
    await db
      .delete(incomingEvents)
      .where(
        and(eq(incomingEvents.sourceType, 'COMMUNITY'), inArray(incomingEvents.externalId, subs)),
      );
    if (eventIds.length > 0) await db.delete(events).where(inArray(events.id, eventIds));
  }
  await db
    .delete(adminAuditLog)
    .where(or(inArray(adminAuditLog.adminId, ids), inArray(adminAuditLog.targetId, ids)));
  await db.delete(communitySubmissions).where(inArray(communitySubmissions.submitterId, ids));
  if (venueIdList.length > 0) await db.delete(venues).where(inArray(venues.id, venueIdList));
  await db.delete(users).where(inArray(users.id, ids));
});

afterAll(async () => {
  await pool.end();
});

describe('createSubmission against real Postgres', () => {
  it('decides auto-publish from the DB role alone: DB USER stays PENDING, a vetted DB PROMOTER publishes', async () => {
    const admin = await makeUser('ADMIN');
    const plainUser = await makeUser('USER');
    const promoter = await makeUser('PROMOTER', { roleChangedAt: daysAgo(30) });
    const demoted = await makeUser('PROMOTER', { roleChangedAt: daysAgo(30) });
    await seedApproved(plainUser, admin, daysAgo(10), THRESHOLD);
    await seedApproved(promoter, admin, daysAgo(10), THRESHOLD);
    await seedApproved(demoted, admin, daysAgo(10), THRESHOLD);
    // A token issued while promoted still says PROMOTER, but the DB now says USER.
    await db.update(users).set({ role: 'USER' }).where(eq(users.id, demoted));

    expect((await submit(plainUser)).status).toBe('PENDING');
    expect((await submit(demoted)).status).toBe('PENDING');

    const published = await submit(promoter);
    expect(published.status).toBe('APPROVED');
    const [stored] = await db
      .select()
      .from(communitySubmissions)
      .where(eq(communitySubmissions.id, published.id));
    expect(stored?.status).toBe('APPROVED');
  });

  it('counts approvals only since role_changed_at; NULL role_changed_at counts all history', async () => {
    const admin = await makeUser('ADMIN');
    const promotedAt = daysAgo(20);
    const promoter = await makeUser('PROMOTER', { roleChangedAt: promotedAt });
    const sqlPromoter = await makeUser('PROMOTER'); // role_changed_at NULL: set by SQL

    // Before the promotion: a full threshold of approvals that must not count.
    await seedApproved(promoter, admin, daysAgo(40), THRESHOLD);
    expect((await submit(promoter)).status).toBe('PENDING');

    // After the promotion, one short of the threshold: still PENDING.
    await seedApproved(promoter, admin, daysAgo(10), THRESHOLD - 1);
    expect((await submit(promoter)).status).toBe('PENDING');

    // The last approval needed.
    await seedApproved(promoter, admin, daysAgo(5), 1);
    expect((await submit(promoter)).status).toBe('APPROVED');

    // NULL role_changed_at keeps the old all-history rule.
    await seedApproved(sqlPromoter, admin, daysAgo(400), THRESHOLD);
    expect((await submit(sqlPromoter)).status).toBe('APPROVED');
  });

  it('401s for an account that no longer exists and creates nothing', async () => {
    const missing = randomUUID();
    const err = await submit(missing).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnauthorizedError);
    const rows = await db
      .select({ id: communitySubmissions.id })
      .from(communitySubmissions)
      .where(eq(communitySubmissions.submitterId, missing));
    expect(rows).toHaveLength(0);
  });

  // Cases "linearizable role change" and "no deadlock while waiting on the dedup lock" share one setup, so
  // they are one test: a second connection holds the dedup advisory lock, which parks a vetted
  // createSubmission at its own lock acquire, after it has taken users FOR SHARE and before the insert.
  it('a role change queues behind a parked submission and lands after it, with no 40P01', async () => {
    const admin = await makeUser('ADMIN');
    const promoter = await makeUser('PROMOTER', { roleChangedAt: daysAgo(30) });
    await seedApproved(promoter, admin, daysAgo(10), THRESHOLD);

    const holder = await pool.connect();
    let broken = false;
    let submission: ReturnType<typeof submit> | undefined;
    let roleChange: Promise<{ changed: boolean }> | undefined;
    try {
      await holder.query('begin');
      await holder.query(`set local lock_timeout = '8s'`); // hang guard
      await holder.query('select pg_advisory_xact_lock($1)', [DEDUP_LOCK_KEY]);
      const holderPid = Number(
        ((await holder.query('select pg_backend_pid() as pid')).rows[0] as { pid: number }).pid,
      );

      submission = submit(promoter);
      submission.catch(() => undefined);
      // Parked on the dedup lock with users FOR SHARE already held; the insert has not run yet.
      const submissionPid = await waitForWaiter(holderPid, 'the submission', [submission]);

      // The demotion must queue behind the submission's users FOR SHARE.
      roleChange = db.transaction((tx) => setUserRole(tx, admin, promoter, 'USER', {}));
      roleChange.catch(() => undefined);
      await waitForWaiter(submissionPid, 'the role change', [submission, roleChange]);
      expect((await roleRow(promoter)).role).toBe('PROMOTER'); // not applied yet

      await holder.query('commit'); // let the dedup lock go

      const [subResult, roleResult] = await Promise.allSettled([submission, roleChange]);
      for (const r of [subResult, roleResult]) {
        if (r.status === 'rejected') expect(pgErrorCode(r.reason)).not.toBe('40P01');
      }
      if (subResult.status === 'rejected') throw subResult.reason;
      if (roleResult.status === 'rejected') throw roleResult.reason;

      // Submitted while still a promoter, so it published; the demotion landed afterwards.
      expect(subResult.value.status).toBe('APPROVED');
      expect(roleResult.value).toEqual({ changed: true });
      const row = await roleRow(promoter);
      expect(row.role).toBe('USER');
      expect(row.roleChangedAt!.getTime()).toBeGreaterThan(subResult.value.createdAt.getTime());
    } catch (err) {
      broken = true;
      throw err;
    } finally {
      await holder.query('rollback').catch(() => undefined);
      holder.release(broken ? true : undefined);
      await submission?.catch(() => undefined);
      await roleChange?.catch(() => undefined);
    }
  });

  // The window FOR SHARE closes: between reading the role and the insert's FK lock. A demotion is held open
  // uncommitted; the submission starts. With FOR SHARE its first read waits on the demotion's row lock and
  // then returns the committed row (USER), so it stays PENDING. Without FOR SHARE the plain read would see
  // the old PROMOTER row, the insert's FK check would wait instead, and the submission would auto-publish
  // after the demotion committed.
  it('a submission that starts behind an uncommitted demotion sees the demoted role and stays PENDING', async () => {
    const admin = await makeUser('ADMIN');
    const promoter = await makeUser('PROMOTER', { roleChangedAt: daysAgo(30) });
    await seedApproved(promoter, admin, daysAgo(10), THRESHOLD);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let demotionPid = -1;

    const demotion = db.transaction(async (tx) => {
      await setUserRole(tx, admin, promoter, 'USER', {});
      const res = await tx.execute(sql`select pg_backend_pid()::int as pid`);
      demotionPid = Number((res.rows[0] as { pid: number }).pid);
      locked();
      await gate; // keep the uncommitted role change (and its row lock) open
    });
    demotion.catch(() => undefined);

    let submission: ReturnType<typeof submit> | undefined;
    try {
      // A demotion that throws before signalling must fail the test, not hang it.
      await Promise.race([lockTaken, demotion]);

      submission = submit(promoter);
      submission.catch(() => undefined);
      await waitForWaiter(demotionPid, 'the submission', [submission, demotion]);

      release(); // commit the demotion
      await demotion;
      const result = await submission;

      expect(result.status).toBe('PENDING');
      expect((await roleRow(promoter)).role).toBe('USER');
    } finally {
      release();
      await demotion.catch(() => undefined);
      await submission?.catch(() => undefined);
    }
  });

  // A dedup-lock holder that needs FOR UPDATE on the venue must not deadlock with a vetted submission
  // parked on the lock: the submission takes the lock before its insert, so it holds no venue row lock.
  it('a vetted submission on a venue parks without a venue lock, so a lock holder can update the venue', async () => {
    const admin = await makeUser('ADMIN');
    const promoter = await makeUser('PROMOTER', { roleChangedAt: daysAgo(30) });
    await seedApproved(promoter, admin, daysAgo(10), THRESHOLD);
    const venueId = await makeVenue();
    const tmId = `realdb-tm-${randomUUID()}`;

    const holder = await pool.connect();
    let broken = false;
    let submission: ReturnType<typeof submitAt> | undefined;
    try {
      await holder.query('begin');
      await holder.query('select pg_advisory_xact_lock($1)', [DEDUP_LOCK_KEY]);
      await holder.query(`set local lock_timeout = '500ms'`); // 55P03 instead of a hang if the submission holds the venue
      const holderPid = Number(
        ((await holder.query('select pg_backend_pid() as pid')).rows[0] as { pid: number }).pid,
      );

      submission = submitAt(promoter, venueId);
      submission.catch(() => undefined);
      await waitForWaiter(holderPid, 'the submission', [submission]);

      await holder.query('select id from venues where id = $1 for update', [venueId]);
      await holder.query('update venues set ticketmaster_id = $1 where id = $2', [tmId, venueId]);
      await holder.query('commit');

      expect((await submission).status).toBe('APPROVED');
      const [venue] = await db.select().from(venues).where(eq(venues.id, venueId));
      expect(venue?.ticketmasterId).toBe(tmId);
    } catch (err) {
      broken = true;
      throw err;
    } finally {
      await holder.query('rollback').catch(() => undefined);
      holder.release(broken ? true : undefined);
      await submission?.catch(() => undefined);
    }
  });

  it('a venue deleted after the existence check gives the same 400 as the check, and writes nothing', async () => {
    const user = await makeUser('USER');
    const venueId = await makeVenue();

    const deleter = await pool.connect();
    let broken = false;
    let submission: ReturnType<typeof submitAt> | undefined;
    try {
      await deleter.query('begin');
      await deleter.query(`set local lock_timeout = '8s'`); // hang guard
      await deleter.query('delete from venues where id = $1', [venueId]);
      const deleterPid = Number(
        ((await deleter.query('select pg_backend_pid() as pid')).rows[0] as { pid: number }).pid,
      );

      // The check still sees the venue (uncommitted delete); the insert's FK check queues on it.
      submission = submitAt(user, venueId);
      submission.catch(() => undefined);
      await waitForWaiter(deleterPid, 'the submission', [submission]);
      await deleter.query('commit');

      const err = await submission.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).details).toEqual({ field: 'venueId' });
      const rows = await db
        .select({ id: communitySubmissions.id })
        .from(communitySubmissions)
        .where(eq(communitySubmissions.submitterId, user));
      expect(rows).toHaveLength(0);
    } catch (err) {
      broken = true;
      throw err;
    } finally {
      await deleter.query('rollback').catch(() => undefined);
      deleter.release(broken ? true : undefined);
      await submission?.catch(() => undefined);
    }
  });
});
