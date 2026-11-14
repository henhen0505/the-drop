import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { incomingEvents } from '../../src/db/schema/event-sources';
import { events } from '../../src/db/schema/events';
import { eventReports } from '../../src/db/schema/reports';
import { processIncomingEvent } from '../../src/dedup/processor';
import { deleteAdminEvent } from '../../src/modules/admin/admin-event.service';
import { createReport } from '../../src/modules/reports/report.service';
import { ConflictError, NotFoundError } from '../../src/utils/errors';
import { pgErrorCode, pgErrorConstraint } from '../../src/utils/pg-error';
import {
  DEDUP_LOCK_KEY,
  advisoryWaiters,
  cleanupReportRows,
  holdRowLock,
  insertReportSql,
  makeEvent,
  makeLinkedIncoming,
  makeUser,
  openTx,
  outcomeOf,
  seedReport,
  settle,
  started,
  waitForBlocked,
  waitForWaiterOn,
  within,
} from './reports-harness';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). deleteAdminEvent with listing reports
// (F3.5 "Delete integration", W3/D17): a referenced DRAFT is a 409, never cancelled, and the delete's dedup
// lock and row lock against report inserts and the ingestion pipeline. Each concurrency test names the line
// whose removal fails it.

// Far from every other realdb event, so the pipeline's candidate search (start +/- 1 day) sees only ours.
const PIPELINE_START = '2047-06-15T03:00:00Z';
const RETRY = 'Another change was in progress; retry';

async function eventRow(id: string) {
  const [row] = await db.select().from(events).where(eq(events.id, id));
  return row;
}

const deleteAudit = (adminId: string) =>
  db
    .select()
    .from(adminAuditLog)
    .where(and(eq(adminAuditLog.adminId, adminId), eq(adminAuditLog.action, 'delete_event')));

async function incomingRow(id: string) {
  const [row] = await db.select().from(incomingEvents).where(eq(incomingEvents.id, id));
  if (!row) throw new Error('incoming record vanished');
  return row;
}

afterEach(async () => {
  await cleanupReportRows();
});

afterAll(async () => {
  await pool.end();
});

describe('deleteAdminEvent with reports', () => {
  it('a DRAFT with any report is a 409 and stays a DRAFT; a DRAFT only named as a duplicate is deleted; a published one is cancelled', async () => {
    const admin = await makeUser('ADMIN');
    const reporter = await makeUser();

    const reported = await makeEvent('DRAFT');
    await seedReport({ eventId: reported, reporterId: reporter, status: 'RESOLVED' });
    const err = await deleteAdminEvent(admin, reported).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({
      reason: 'REFERENCED_DRAFT',
      ingestionCount: 0,
      submissionCount: 0,
      reportCount: 1,
    });
    expect((err as ConflictError).message).toBe(
      "This draft is linked to 0 ingestion records / 0 submissions / 1 reports, so it can't be deleted. It stays unpublished.",
    );
    expect((await eventRow(reported))?.status).toBe('DRAFT');

    const named = await makeEvent('DRAFT');
    const pointer = await seedReport({
      eventId: await makeEvent(),
      reporterId: reporter,
      reason: 'DUPLICATE',
      duplicateOfEventId: named,
    });
    await deleteAdminEvent(admin, named);
    expect(await eventRow(named)).toBeUndefined();
    const [pointing] = await db.select().from(eventReports).where(eq(eventReports.id, pointer));
    expect(pointing?.duplicateOfEventId).toBeNull();

    const live = await makeEvent('PUBLISHED');
    const onLive = await seedReport({ eventId: live, reporterId: await makeUser() });
    await deleteAdminEvent(admin, live);
    expect((await eventRow(live))?.status).toBe('CANCELLED');
    const [kept] = await db.select().from(eventReports).where(eq(eventReports.id, onLive));
    expect(kept?.eventId).toBe(live);

    // Audited only when something changed: the delete and the cancel, not the 409.
    expect(
      (await deleteAudit(admin))
        .map((r) => [r.targetId, (r.details as { mode: string }).mode])
        .sort(),
    ).toEqual(
      [
        [named, 'deleted'],
        [live, 'cancelled'],
      ].sort(),
    );
  });
});

describe('deleteAdminEvent against report inserts in flight', () => {
  // Claim 3. Kill: `.for('update')` in applyAdminEventDelete (admin-event.service.ts:660) -> the count misses
  // the uncommitted report, the DELETE queues on its KEY SHARE and then fails the NO ACTION check: a 500.
  it('a report insert holding its FK lock on a DRAFT: the delete waits for it, counts it, and answers 409', async () => {
    const admin = await makeUser('ADMIN');
    const reporter = await makeUser();
    // A draft whose reporter read it while it was still published (the insert's own check passed then).
    const draft = await makeEvent('DRAFT');

    const inserter = await openTx();
    let del: Promise<unknown> | undefined;
    try {
      await inserter.client.query(insertReportSql, [draft, reporter, 'SCAM', null]);
      del = started(deleteAdminEvent(admin, draft));
      await waitForWaiterOn(inserter.pid);
      await inserter.commit();
      await within(
        del.catch(() => undefined),
        10_000,
        'delete',
      );
    } finally {
      await inserter.abandon();
      await Promise.allSettled([del]);
    }

    const result = await settle(del!);
    expect(result.ok ? 'deleted' : result.error).toBeInstanceOf(ConflictError);
    expect((result as { error: ConflictError }).error.details).toEqual({
      reason: 'REFERENCED_DRAFT',
      ingestionCount: 0,
      submissionCount: 0,
      reportCount: 1,
    });
    expect((await eventRow(draft))?.status).toBe('DRAFT');
    expect(await deleteAudit(admin)).toHaveLength(0);
  });

  // A control, no kill-line: the DELETE statement itself takes the row lock the late insert queues on. The
  // FK path is only reachable by an insert whose event read predates the unpublish; createReport's own read
  // refuses a DRAFT, so a create that starts after the delete commits gets the 404 from that read.
  it('an insert arriving while the delete is open waits, then fails on the event FK; a later createReport is a 404', async () => {
    const admin = await makeUser('ADMIN');
    const reporter = await makeUser();
    const draft = await makeEvent('DRAFT');

    const holder = await holdRowLock('users', admin); // parks the delete at its audit insert, row deleted
    const racer = await openTx();
    let del: Promise<unknown> | undefined;
    let insert: Promise<unknown> | undefined;
    try {
      del = started(deleteAdminEvent(admin, draft));
      await waitForWaiterOn(holder.pid);
      insert = started(racer.client.query(insertReportSql, [draft, reporter, 'SCAM', null]));
      await waitForBlocked(2);
      await holder.commit();
      await within(
        insert.catch(() => undefined),
        10_000,
        'insert',
      );
      await racer.abandon();
      await within(
        del.catch(() => undefined),
        10_000,
        'delete',
      );
    } finally {
      await holder.abandon();
      await racer.abandon();
      await Promise.allSettled([del, insert]);
    }

    expect(outcomeOf(await settle(del!))).toBe('ok');
    const insertErr = await insert!.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgErrorCode(insertErr)).toBe('23503');
    expect(pgErrorConstraint(insertErr)).toBe('event_reports_event_id_events_id_fk');
    expect(await eventRow(draft)).toBeUndefined();

    const late = await createReport(reporter, draft, { reason: 'SCAM' }).catch((e: unknown) => e);
    expect(late).toBeInstanceOf(NotFoundError);
  });

  // Kill: the 40P01 catch in deleteAdminEvent (admin-event.service.ts:636) -> a 500.
  it('maps a real 40P01 to a 409 retry and changes nothing', async () => {
    const admin = await makeUser('ADMIN');
    const reporter = await makeUser();
    const draft = await makeEvent('DRAFT');

    // A forced cycle, for the mapping: the raw session holds KEY SHARE on the draft (its report insert's FK
    // check), the delete queues on it with the dedup lock held, then the raw session asks for the dedup lock.
    // The raw session gets a 30 s deadlock_timeout and the delete keeps the default 1 s, so the delete is the
    // victim provided the cycle closes within that second; the poll closes it in milliseconds. SET
    // deadlock_timeout needs a superuser (CI's POSTGRES_USER and a container's default user are).
    const other = await openTx();
    let del: Promise<unknown> | undefined;
    let otherWait: Promise<unknown> | undefined;
    try {
      await other.client.query("SET LOCAL deadlock_timeout = '30s'");
      await other.client.query(insertReportSql, [draft, reporter, 'SCAM', null]);
      del = started(deleteAdminEvent(admin, draft));
      await waitForWaiterOn(other.pid);
      otherWait = started(other.client.query('SELECT pg_advisory_xact_lock($1)', [DEDUP_LOCK_KEY]));
      // The raw session gets the lock once the delete is aborted; it is closed before waiting on the delete.
      await within(otherWait, 10_000, 'raw session gets the dedup lock');
      await other.abandon();
      await within(
        del.catch(() => undefined),
        10_000,
        'delete',
      );
    } finally {
      await other.abandon();
      await Promise.allSettled([del, otherWait]);
    }

    const result = await settle(del!);
    expect(result.ok ? 'deleted' : result.error).toBeInstanceOf(ConflictError);
    expect((result as { error: Error }).error.message).toBe(RETRY);
    expect((await eventRow(draft))?.status).toBe('DRAFT');
    expect(await deleteAudit(admin)).toHaveLength(0);
  });
});

describe('deleteAdminEvent against the ingestion pipeline (R12)', () => {
  // Kill: acquireDedupLock in applyAdminEventDelete (admin-event.service.ts:649) -> the pipeline does not wait,
  // matches the draft by external id, queues on the delete's row lock, finds the row gone and marks the record
  // FAILED (never retried).
  it('delete first: a record matching the draft waits on the dedup lock, then is processed without it, never FAILED', async () => {
    const admin = await makeUser('ADMIN');
    const draft = await makeEvent('DRAFT', new Date(PIPELINE_START));
    const { incomingId } = await makeLinkedIncoming(draft, PIPELINE_START);

    const holder = await holdRowLock('users', admin); // parks the delete at its audit insert, row deleted
    let del: Promise<unknown> | undefined;
    let pipeline: Promise<unknown> | undefined;
    let queuedOnDedupLock = -1;
    try {
      del = started(deleteAdminEvent(admin, draft));
      await waitForWaiterOn(holder.pid);
      pipeline = started(processIncomingEvent(incomingId));
      await waitForBlocked(2);
      queuedOnDedupLock = await advisoryWaiters();
      await holder.commit();
      await within(Promise.allSettled([del, pipeline]), 10_000, 'delete and pipeline');
    } finally {
      await holder.abandon();
      await Promise.allSettled([del, pipeline]);
    }

    expect(outcomeOf(await settle(del!))).toBe('ok');
    expect(await eventRow(draft)).toBeUndefined();
    const record = await incomingRow(incomingId);
    expect({ status: record.status, error: record.error }).toEqual({
      status: 'PROCESSED',
      error: null,
    });
    expect(record.matchDecision).toBe('NO_MATCH');
    expect(record.matchedEventId).not.toBe(draft);
    expect(queuedOnDedupLock).toBe(1);
  });

  // A control, no kill-line: with the pipeline already inside its transaction the delete queues behind it
  // (on the dedup lock now; on the row before the fix), then counts the record it linked.
  it('pipeline first: the delete waits for it, then counts the linked record and answers 409', async () => {
    const admin = await makeUser('ADMIN');
    const draft = await makeEvent('DRAFT', new Date(PIPELINE_START));
    const { incomingId } = await makeLinkedIncoming(draft, PIPELINE_START);

    // Parks the pipeline inside its transaction (dedup lock held) at mergeIntoEvent's row lock on the draft.
    const holder = await holdRowLock('events', draft, 'NO KEY UPDATE');
    let del: Promise<unknown> | undefined;
    let pipeline: Promise<unknown> | undefined;
    try {
      pipeline = started(processIncomingEvent(incomingId));
      await waitForWaiterOn(holder.pid);
      del = started(deleteAdminEvent(admin, draft));
      await waitForBlocked(2);
      await holder.commit();
      await within(Promise.allSettled([del, pipeline]), 10_000, 'delete and pipeline');
    } finally {
      await holder.abandon();
      await Promise.allSettled([del, pipeline]);
    }

    const record = await incomingRow(incomingId);
    expect({ status: record.status, matched: record.matchedEventId }).toEqual({
      status: 'PROCESSED',
      matched: draft,
    });
    const result = await settle(del!);
    expect(result.ok ? 'deleted' : result.error).toBeInstanceOf(ConflictError);
    expect((result as { error: ConflictError }).error.details).toEqual({
      reason: 'REFERENCED_DRAFT',
      ingestionCount: 1,
      submissionCount: 0,
      reportCount: 0,
    });
    expect((await eventRow(draft))?.status).toBe('DRAFT');
  });
});
