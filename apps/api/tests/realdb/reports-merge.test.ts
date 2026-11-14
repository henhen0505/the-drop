import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { incomingEvents } from '../../src/db/schema/event-sources';
import { events } from '../../src/db/schema/events';
import { eventReports } from '../../src/db/schema/reports';
import { processIncomingEvent } from '../../src/dedup/processor';
import { mergeEvents } from '../../src/modules/admin/event-merge.service';
import { setEventState } from '../../src/modules/events/user-event-state.service';
import { createReport, listMyReports } from '../../src/modules/reports/report.service';
import { ConflictError, NotFoundError, ValidationError } from '../../src/utils/errors';
import { pgErrorCode, pgErrorConstraint } from '../../src/utils/pg-error';
import {
  advisoryWaiters,
  cleanupReportRows,
  holdRowLock,
  insertReportSql,
  makeBilledArtist,
  makeEvent,
  makeLinkedIncoming,
  makeUser,
  openTx,
  outcomeOf,
  seedReport,
  settle,
  settledOrBlocked,
  started,
  waitForBlocked,
  waitForWaiterOn,
  waitPastDeadlockCheck,
  waiterOn,
  within,
} from './reports-harness';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). mergeEvents' report steps (F3.5 steps
// 0-6) and their races with report inserts, which the unit tests only see as recorded statements. Each
// concurrency test names the line whose removal fails it; those lines were mutated and the test watched
// fail. Merges are parked in three places:
//  - at the kept-event lock, by a raw FOR NO KEY UPDATE holder on the kept event (after step 0);
//  - between the report steps and the DELETE, by a FOR UPDATE holder on an artist only the merged event bills
//    (the event_artists insert's FK check queues on it);
//  - after the DELETE, by a FOR UPDATE holder on the admin's users row (the merge_events audit insert queues).
//    Only when no report is auto-resolved: steps 1 and 2 write reviewed_by, whose FK check would park there.

const merge = (adminId: string, keepEventId: string, mergeEventId: string) =>
  mergeEvents(adminId, { keepEventId, mergeEventId });

async function report(id: string) {
  const [row] = await db.select().from(eventReports).where(eq(eventReports.id, id));
  if (!row) throw new Error(`report ${id} vanished`);
  return row;
}

const reportsBy = (reporterId: string) =>
  db.select().from(eventReports).where(eq(eventReports.reporterId, reporterId));

async function eventExists(id: string): Promise<boolean> {
  return (await db.select({ id: events.id }).from(events).where(eq(events.id, id))).length > 0;
}

const auditOf = (adminId: string, action: string) =>
  db
    .select()
    .from(adminAuditLog)
    .where(and(eq(adminAuditLog.adminId, adminId), eq(adminAuditLog.action, action)));

const RETRY = 'Another change was in progress; retry';

afterEach(async () => {
  await cleanupReportRows();
});

afterAll(async () => {
  await pool.end();
});

describe('merge moves and resolves reports (F3.5 steps 1-6)', () => {
  it('happy path: DUPLICATEs the merge answers are resolved and audited, the rest move and keep their state', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const u = [
      await makeUser(),
      await makeUser(),
      await makeUser(),
      await makeUser(),
      await makeUser(),
    ];
    const namesKept = await seedReport({
      eventId: merged,
      reporterId: u[0]!,
      reason: 'DUPLICATE',
      duplicateOfEventId: keep,
    });
    const namesNone = await seedReport({ eventId: merged, reporterId: u[1]!, reason: 'DUPLICATE' });
    const keptNamesMerged = await seedReport({
      eventId: keep,
      reporterId: u[2]!,
      reason: 'DUPLICATE',
      duplicateOfEventId: merged,
    });
    const open = await seedReport({ eventId: merged, reporterId: u[3]!, reason: 'WRONG_VENUE' });
    const dismissed = await seedReport({
      eventId: merged,
      reporterId: u[4]!,
      reason: 'SPAM',
      status: 'DISMISSED',
    });

    const before = Date.now();
    await merge(admin, keep, merged);
    const after = Date.now();

    expect(await eventExists(merged)).toBe(false);
    for (const id of [namesKept, namesNone, keptNamesMerged]) {
      const row = await report(id);
      expect(row).toMatchObject({
        eventId: keep,
        status: 'RESOLVED',
        resolution: 'EVENT_MERGED',
        reviewedBy: admin,
        resolutionNote: null,
        duplicateOfEventId: null,
      });
      expect(row.reviewedAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
      expect(row.reviewedAt!.getTime()).toBeLessThanOrEqual(after + 1000);
    }
    expect(await report(open)).toMatchObject({
      eventId: keep,
      status: 'OPEN',
      resolution: null,
      reviewedBy: null,
      reviewedAt: null,
    });
    expect(await report(dismissed)).toMatchObject({
      eventId: keep,
      status: 'DISMISSED',
      reviewedAt: new Date('2031-01-01T00:00:00Z'),
    });

    const [mergeRow] = await auditOf(admin, 'merge_events');
    expect(mergeRow?.targetId).toBe(keep);
    expect(mergeRow?.details).toMatchObject({
      mergedEventId: merged,
      reportsMoved: 4,
      reportsAutoResolved: 3,
    });
    const resolved = await auditOf(admin, 'report_resolved');
    expect(resolved.map((r) => r.targetId).sort()).toEqual(
      [namesKept, namesNone, keptNamesMerged].sort(),
    );
    const byTarget = new Map(resolved.map((r) => [r.targetId, r]));
    expect(byTarget.get(namesKept)).toMatchObject({
      targetType: 'report',
      details: {
        eventId: merged, // where the report was when the merge resolved it
        reason: 'DUPLICATE',
        resolution: 'EVENT_MERGED',
        note: null,
        mergedEventId: merged,
        keptEventId: keep,
      },
    });
    expect(byTarget.get(keptNamesMerged)?.details).toMatchObject({ eventId: keep });

    // The reporter's own list follows the report to the kept event.
    const mine = await listMyReports(u[3]!, {});
    expect(mine.data.map((r) => r.event.id)).toEqual([keep]);
  });

  // §6 item 6. Kill: step 4 (event-merge.service.ts:207-212) -> the DELETE fails on the NO ACTION FK
  // (23503 event_reports_event_id_events_id_fk), the merge rolls back and every report is still there.
  it('every report on the merged event moves, whatever its status; without the repoint the merge fails loudly and loses nothing', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const ids = [
      await seedReport({
        eventId: merged,
        reporterId: await makeUser(),
        reason: 'WRONG_DATE_TIME',
      }),
      await seedReport({ eventId: merged, reporterId: await makeUser(), status: 'RESOLVED' }),
      await seedReport({ eventId: merged, reporterId: await makeUser(), status: 'DISMISSED' }),
    ];

    const result = await settle(merge(admin, keep, merged));

    // Nothing lost, whichever way the merge went.
    const rows = await db.select().from(eventReports).where(inArray(eventReports.id, ids));
    expect(rows).toHaveLength(3);
    expect(outcomeOf(result)).toBe('ok');
    expect(rows.map((r) => [r.eventId, r.status]).sort()).toEqual(
      [
        [keep, 'DISMISSED'],
        [keep, 'OPEN'],
        [keep, 'RESOLVED'],
      ].sort(),
    );
    expect((await auditOf(admin, 'merge_events'))[0]?.details).toMatchObject({
      reportsMoved: 3,
      reportsAutoResolved: 0,
    });
    expect(await auditOf(admin, 'report_resolved')).toHaveLength(0); // logAdminActions([]) is a no-op
  });

  // Claim 4. Kill: step 3 (event-merge.service.ts:190-206) moved after step 5 -> 23514 chk_event_reports_duplicate.
  it('a DUPLICATE pair naming each other across the merge: the pointers are cleared before the repoint', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const onMerged = await seedReport({
      eventId: merged,
      reporterId: await makeUser(),
      reason: 'DUPLICATE',
      duplicateOfEventId: keep,
    });
    const onKept = await seedReport({
      eventId: keep,
      reporterId: await makeUser(),
      reason: 'DUPLICATE',
      duplicateOfEventId: merged,
    });

    expect(outcomeOf(await settle(merge(admin, keep, merged)))).toBe('ok');

    for (const id of [onMerged, onKept]) {
      expect(await report(id)).toMatchObject({
        eventId: keep,
        duplicateOfEventId: null,
        status: 'RESOLVED',
        resolution: 'EVENT_MERGED',
      });
    }
  });

  // Claim 5. Kill: step 2 (event-merge.service.ts:177-189) -> step 4 hits 23505 on the open-report index.
  it('a reporter with an OPEN report on each event keeps the kept one; the other is closed as consolidated', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const reporter = await makeUser();
    const kept = await seedReport({ eventId: keep, reporterId: reporter, reason: 'WRONG_VENUE' });
    const folded = await seedReport({
      eventId: merged,
      reporterId: reporter,
      reason: 'WRONG_DATE_TIME',
    });

    expect(outcomeOf(await settle(merge(admin, keep, merged)))).toBe('ok');

    expect(await report(kept)).toMatchObject({ eventId: keep, status: 'OPEN' });
    expect(await report(folded)).toMatchObject({
      eventId: keep,
      status: 'RESOLVED',
      resolution: 'EVENT_MERGED',
      resolutionNote: 'Consolidated after event merge',
      reviewedBy: admin,
    });
    const audit = await auditOf(admin, 'report_resolved');
    expect(audit.map((r) => [r.targetId, (r.details as { note: unknown }).note])).toEqual([
      [folded, 'Consolidated after event merge'],
    ]);
  });

  // Claim 6. Kill: the step-1 predicate `isNull(duplicateOfEventId) or eq(duplicateOfEventId, keepEventId)`
  // (event-merge.service.ts:164-167) -> the report is resolved instead of moving OPEN.
  it('a DUPLICATE report on the merged event naming a third event moves and stays OPEN', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged, third] = [await makeEvent(), await makeEvent(), await makeEvent()];
    const id = await seedReport({
      eventId: merged,
      reporterId: await makeUser(),
      reason: 'DUPLICATE',
      duplicateOfEventId: third,
    });

    expect(outcomeOf(await settle(merge(admin, keep, merged)))).toBe('ok');

    expect(await report(id)).toMatchObject({
      eventId: keep,
      duplicateOfEventId: third,
      status: 'OPEN',
      reviewedAt: null,
    });
    expect(await auditOf(admin, 'report_resolved')).toHaveLength(0);
  });

  // Claim 7. Kill: step 5 (event-merge.service.ts:213-217) -> the DELETE's SET NULL clears the pointer.
  it('reports on a third event that named the merged event now name the kept event', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged, third] = [await makeEvent(), await makeEvent(), await makeEvent()];
    const id = await seedReport({
      eventId: third,
      reporterId: await makeUser(),
      reason: 'DUPLICATE',
      duplicateOfEventId: merged,
    });

    expect(outcomeOf(await settle(merge(admin, keep, merged)))).toBe('ok');

    expect(await report(id)).toMatchObject({
      eventId: third,
      duplicateOfEventId: keep,
      status: 'OPEN',
    });
  });
});

describe('merge against report inserts in flight', () => {
  // Claim 1. Kill: `.for('update')` on the merged-event select (event-merge.service.ts:73) -> the merge does not
  // wait, its DELETE then queues on the insert's KEY SHARE and fails the NO ACTION check: 23503, a 500.
  it('an insert that holds its FK lock on the merged event commits first and is repointed', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const reporter = await makeUser();

    const inserter = await openTx();
    let run: Promise<unknown> | undefined;
    let id = '';
    try {
      const { rows } = await inserter.client.query<{ id: string }>(insertReportSql, [
        merged,
        reporter,
        'WRONG_VENUE',
        null,
      ]);
      id = rows[0]!.id;
      run = started(merge(admin, keep, merged));
      await waitForWaiterOn(inserter.pid);
      await inserter.commit();
      await within(
        run.catch(() => undefined),
        10_000,
        'merge',
      );
    } finally {
      await inserter.abandon();
      await Promise.allSettled([run]);
    }

    expect(outcomeOf(await settle(run!))).toBe('ok');
    expect(await report(id)).toMatchObject({ eventId: keep, status: 'OPEN' });
    expect((await auditOf(admin, 'merge_events'))[0]?.details).toMatchObject({ reportsMoved: 1 });
  });

  // Claim 1, duplicate target. Kill: event-merge.service.ts:73 as above -> step 5 misses the uncommitted row,
  // then the DELETE's SET NULL clears its pointer once it commits: the merge succeeds and the target is lost.
  it('an insert on a third event naming the merged event commits first and ends up naming the kept event', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged, third] = [await makeEvent(), await makeEvent(), await makeEvent()];
    const reporter = await makeUser();

    const inserter = await openTx();
    let run: Promise<unknown> | undefined;
    let id = '';
    try {
      const { rows } = await inserter.client.query<{ id: string }>(insertReportSql, [
        third,
        reporter,
        'DUPLICATE',
        merged,
      ]);
      id = rows[0]!.id;
      run = started(merge(admin, keep, merged));
      await waitForWaiterOn(inserter.pid);
      await inserter.commit();
      await within(
        run.catch(() => undefined),
        10_000,
        'merge',
      );
    } finally {
      await inserter.abandon();
      await Promise.allSettled([run]);
    }

    expect(outcomeOf(await settle(run!))).toBe('ok');
    expect(await report(id)).toMatchObject({ eventId: third, duplicateOfEventId: keep });
  });

  // Claim 2 / §6 item 12. Kills: report.service.ts:111 (event FK -> 404; a raw 23503 is a 500), and
  // event-merge.service.ts:73 (without the merged-event lock the insert commits, and the merge's DELETE 500s).
  it('a createReport on the merged event after step 0 waits, then gets a 404; the merge succeeds', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const reporter = await makeUser();
    const artist = await makeBilledArtist(merged);

    const holder = await holdRowLock('artists', artist); // parks the merge after step 5, before its DELETE
    let run: Promise<unknown> | undefined;
    let create: Promise<unknown> | undefined;
    let race = '';
    try {
      run = started(merge(admin, keep, merged));
      await waitForWaiterOn(holder.pid);
      create = started(createReport(reporter, merged, { reason: 'SPAM' }));
      race = await settledOrBlocked(create, 2);
      await holder.commit();
      await within(Promise.allSettled([run, create]), 10_000, 'merge and create');
    } finally {
      await holder.abandon();
      await Promise.allSettled([run, create]);
    }

    const created = await settle(create!);
    expect(created.ok ? 'created' : created.error).toBeInstanceOf(NotFoundError);
    expect(outcomeOf(await settle(run!))).toBe('ok');
    expect(race).toBe('blocked');
    expect(await eventExists(merged)).toBe(false);
    expect(await reportsBy(reporter)).toHaveLength(0);
  });

  // R13. Kills: report.service.ts:112 (duplicate FK -> 400; a raw 23503 is a 500), and event-merge.service.ts:73
  // (without the lock the insert commits naming the merged event, and the DELETE's SET NULL silently clears it).
  it('a DUPLICATE report naming the merged event, filed mid-merge: 23503 on exactly the duplicate FK, mapped to a 400', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged, third] = [await makeEvent(), await makeEvent(), await makeEvent()];
    const reporter = await makeUser();
    const rawReporter = await makeUser();
    const artist = await makeBilledArtist(merged);

    const holder = await holdRowLock('artists', artist);
    const raw = await openTx();
    let run: Promise<unknown> | undefined;
    let create: Promise<unknown> | undefined;
    let rawInsert: Promise<unknown> | undefined;
    let race = '';
    let allBlocked = false;
    try {
      run = started(merge(admin, keep, merged));
      await waitForWaiterOn(holder.pid);
      create = started(
        createReport(reporter, third, { reason: 'DUPLICATE', duplicateOfEventId: merged }),
      );
      race = await settledOrBlocked(create, 2);
      // The same statement on a raw connection, to read the constraint name the mapping hides.
      rawInsert = started(
        raw.client.query(insertReportSql, [third, rawReporter, 'DUPLICATE', merged]),
      );
      allBlocked = await waitForBlocked(3, { soft: true });
      await holder.commit();
      // The raw session is closed before waiting on the merge, which may be queued on its insert.
      await within(
        rawInsert.catch(() => undefined),
        10_000,
        'raw insert',
      );
      await raw.abandon();
      await within(Promise.allSettled([run, create]), 10_000, 'merge and create');
    } finally {
      await holder.abandon();
      await raw.abandon();
      await Promise.allSettled([run, create, rawInsert]);
    }

    const created = await settle(create!);
    expect(created.ok ? 'created' : created.error).toBeInstanceOf(ValidationError);
    expect((created as { error: ValidationError }).error.details).toEqual({
      field: 'duplicateOfEventId',
    });
    const rawErr = await rawInsert!.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgErrorCode(rawErr)).toBe('23503');
    expect(pgErrorConstraint(rawErr)).toBe('event_reports_duplicate_of_event_id_events_id_fk');
    expect(outcomeOf(await settle(run!))).toBe('ok');
    expect({ race, allBlocked }).toEqual({ race: 'blocked', allBlocked: true });
    expect(await reportsBy(reporter)).toHaveLength(0);
  });

  // Kill: the EVENT_FK branch in setEventState (user-event-state.service.ts, the pgErrorConstraint check) -> 500.
  it('a saved-state insert on the merged event, mid-merge: 23503 on exactly user_event_states_event_id_events_id_fk, mapped to a 404', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const saver = await makeUser();
    const rawSaver = await makeUser();
    const artist = await makeBilledArtist(merged);

    const holder = await holdRowLock('artists', artist);
    const raw = await openTx();
    let run: Promise<unknown> | undefined;
    let save: Promise<unknown> | undefined;
    let rawInsert: Promise<unknown> | undefined;
    let allBlocked = false;
    try {
      run = started(merge(admin, keep, merged));
      await waitForWaiterOn(holder.pid);
      save = started(setEventState(saver, merged, 'GOING'));
      rawInsert = started(
        raw.client.query(
          "INSERT INTO user_event_states (user_id, event_id, state) VALUES ($1, $2, 'GOING')",
          [rawSaver, merged],
        ),
      );
      allBlocked = await waitForBlocked(3, { soft: true });
      await holder.commit();
      await within(
        rawInsert.catch(() => undefined),
        10_000,
        'raw insert',
      );
      await raw.abandon();
      await within(Promise.allSettled([run, save]), 10_000, 'merge and save');
    } finally {
      await holder.abandon();
      await raw.abandon();
      await Promise.allSettled([run, save, rawInsert]);
    }

    const saved = await settle(save!);
    expect(saved.ok ? 'saved' : saved.error).toBeInstanceOf(NotFoundError);
    const rawErr = await rawInsert!.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgErrorCode(rawErr)).toBe('23503');
    expect(pgErrorConstraint(rawErr)).toBe('user_event_states_event_id_events_id_fk');
    expect(outcomeOf(await settle(run!))).toBe('ok');
    expect(allBlocked).toBe(true);
  });

  // Claim 8, merge side. Kill: the isUniqueViolation catch in mergeEvents (event-merge.service.ts:38) -> 500.
  it('a report on the kept event committed while step 4 waits on it: the merge rolls back with a 409 retry', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const reporter = await makeUser();
    const onMerged = await seedReport({ eventId: merged, reporterId: reporter });

    const inserter = await openTx();
    let run: Promise<unknown> | undefined;
    let filed = '';
    try {
      const { rows } = await inserter.client.query<{ id: string }>(insertReportSql, [
        keep,
        reporter,
        'SPAM',
        null,
      ]);
      filed = rows[0]!.id;
      run = started(merge(admin, keep, merged));
      await waitForWaiterOn(inserter.pid); // step 4 queues on this reporter's slot on the kept event
      await inserter.commit();
      await within(
        run.catch(() => undefined),
        10_000,
        'merge',
      );
    } finally {
      await inserter.abandon();
      await Promise.allSettled([run]);
    }

    const result = await settle(run!);
    expect(result.ok ? 'merged' : result.error).toBeInstanceOf(ConflictError);
    expect((result as { error: Error }).error.message).toBe(
      'A report was filed on this event during the merge; retry',
    );
    expect(await eventExists(merged)).toBe(true);
    expect(await report(onMerged)).toMatchObject({ eventId: merged, status: 'OPEN' });
    expect(await report(filed)).toMatchObject({ eventId: keep, status: 'OPEN' });
    expect(await auditOf(admin, 'merge_events')).toHaveLength(0);
  });

  // Claim 8, reporter side. Kill: the OPEN_REPORT_UNIQUE branch of mapCreateError (report.service.ts:95) -> 500.
  it("a createReport on the kept event while the merge holds the reporter's repointed report: 409 naming that report", async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const reporter = await makeUser();
    const onMerged = await seedReport({ eventId: merged, reporterId: reporter });

    const holder = await holdRowLock('users', admin); // after the DELETE; nothing is auto-resolved here
    let run: Promise<unknown> | undefined;
    let create: Promise<unknown> | undefined;
    try {
      run = started(merge(admin, keep, merged));
      await waitForWaiterOn(holder.pid);
      create = started(createReport(reporter, keep, { reason: 'SPAM' }));
      await waitForBlocked(2); // queued on the merge's uncommitted index entry
      await holder.commit();
      await within(Promise.allSettled([run, create]), 10_000, 'merge and create');
    } finally {
      await holder.abandon();
      await Promise.allSettled([run, create]);
    }

    expect(outcomeOf(await settle(run!))).toBe('ok');
    const created = await settle(create!);
    expect(created.ok ? 'created' : created.error).toBeInstanceOf(ConflictError);
    expect((created as { error: ConflictError }).error.details).toEqual({ reportId: onMerged });
    expect(await reportsBy(reporter)).toHaveLength(1);
  });

  // Claim 9. Kill: `.for('no key update')` -> `.for('update')` on the kept event (event-merge.service.ts:87).
  it("a report insert on the kept event completes while the merge is still open: the kept event's lock lets KEY SHARE through", async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const reporter = await makeUser();

    // Parked after its UPDATE of the kept event and the DELETE, so both the explicit lock and the UPDATE's
    // implicit one are held while the report is filed.
    const holder = await holdRowLock('users', admin);
    let run: Promise<unknown> | undefined;
    let create: Promise<unknown> | undefined;
    let race = '';
    try {
      run = started(merge(admin, keep, merged));
      await waitForWaiterOn(holder.pid);
      create = started(createReport(reporter, keep, { reason: 'SPAM' }));
      race = await settledOrBlocked(create, 2);
      await holder.commit();
      await within(Promise.allSettled([run, create]), 10_000, 'merge and create');
    } finally {
      await holder.abandon();
      await Promise.allSettled([run, create]);
    }

    expect(race).toBe('settled');
    expect(outcomeOf(await settle(create!))).toBe('ok');
    expect(outcomeOf(await settle(run!))).toBe('ok');
    expect((await reportsBy(reporter)).map((r) => r.eventId)).toEqual([keep]);
  });
});

describe('merge vs. a report that deadlocks with it (R11)', () => {
  // The reporter has an OPEN report on the merged event and files a DUPLICATE on the kept event naming the
  // merged one. The insert takes the reporter's slot on the kept event, then waits on the merged event's
  // FOR UPDATE; the merge's step 4 then waits on that slot. A real lock cycle; Postgres aborts whichever
  // backend's deadlock_timeout check sees it first.
  async function setup() {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const reporter = await makeUser();
    const onMerged = await seedReport({ eventId: merged, reporterId: reporter });
    return { admin, keep, merged, reporter, onMerged };
  }

  async function runCycle(
    s: Awaited<ReturnType<typeof setup>>,
    beforeRelease: (createPid: number) => Promise<unknown>,
  ) {
    // Parks the merge right after its merged-event FOR UPDATE, at the kept-event lock. NO KEY UPDATE, so the
    // insert's KEY SHARE on the kept event still goes through.
    const holder = await holdRowLock('events', s.keep, 'NO KEY UPDATE');
    let run: Promise<unknown> | undefined;
    let create: Promise<unknown> | undefined;
    try {
      run = started(merge(s.admin, s.keep, s.merged));
      const mergePid = await waiterOn(holder.pid);
      create = started(
        createReport(s.reporter, s.keep, { reason: 'DUPLICATE', duplicateOfEventId: s.merged }),
      );
      const createPid = await waiterOn(mergePid);
      await beforeRelease(createPid);
      await holder.commit();
      await within(Promise.allSettled([run, create]), 15_000, 'merge and create');
    } finally {
      await holder.abandon();
      await Promise.allSettled([run, create]);
    }
    return { merged: await settle(run!), created: await settle(create!) };
  }

  // Kill: the 40P01 branch of mapCreateError (report.service.ts:115) -> the reporter gets a 500.
  it('insert as the victim (cycle closes inside its first deadlock check): 409 retry, the merge completes', async () => {
    const s = await setup();
    const { merged, created } = await runCycle(s, async () => undefined);

    expect(created.ok ? 'created' : created.error).toBeInstanceOf(ConflictError);
    expect((created as { error: Error }).error.message).toBe(RETRY);
    expect(outcomeOf(merged)).toBe('ok');
    expect(await eventExists(s.merged)).toBe(false);
    const rows = await reportsBy(s.reporter);
    expect(rows.map((r) => [r.id, r.eventId, r.status])).toEqual([[s.onMerged, s.keep, 'OPEN']]);
  });

  // Kill: the 40P01 branch of mergeEvents (event-merge.service.ts:43) -> the admin gets a 500.
  it('merge as the victim (released only after the insert has passed its one deadlock check): 409 retry, the report is filed', async () => {
    const s = await setup();
    const { merged, created } = await runCycle(s, (createPid) => waitPastDeadlockCheck(createPid));

    expect(merged.ok ? 'merged' : merged.error).toBeInstanceOf(ConflictError);
    expect((merged as { error: Error }).error.message).toBe(RETRY);
    expect(outcomeOf(created)).toBe('ok');
    expect(await eventExists(s.merged)).toBe(true);
    const rows = await reportsBy(s.reporter);
    expect(rows.map((r) => [r.eventId, r.reason, r.duplicateOfEventId, r.status]).sort()).toEqual(
      [
        [s.merged, 'WRONG_VENUE', null, 'OPEN'],
        [s.keep, 'DUPLICATE', s.merged, 'OPEN'],
      ].sort(),
    );
    expect(await auditOf(s.admin, 'merge_events')).toHaveLength(0);
  });
});

describe('merge vs. the ingestion pipeline', () => {
  // Kill: acquireDedupLock in runMerge (event-merge.service.ts:61) -> the pipeline does not wait, merges into the
  // merged event under the merge's row lock, finds it deleted, and marks the record FAILED (never retried).
  it('a record for the merged event processed mid-merge waits on the dedup lock, then lands on the kept event', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const { incomingId } = await makeLinkedIncoming(merged);

    const holder = await holdRowLock('users', admin); // after the DELETE, dedup lock held
    let run: Promise<unknown> | undefined;
    let pipeline: Promise<unknown> | undefined;
    let queuedOnDedupLock = -1;
    try {
      run = started(merge(admin, keep, merged));
      await waitForWaiterOn(holder.pid);
      pipeline = started(processIncomingEvent(incomingId));
      await waitForBlocked(2);
      queuedOnDedupLock = await advisoryWaiters();
      await holder.commit();
      await within(Promise.allSettled([run, pipeline]), 10_000, 'merge and pipeline');
    } finally {
      await holder.abandon();
      await Promise.allSettled([run, pipeline]);
    }

    expect(outcomeOf(await settle(run!))).toBe('ok');
    const [record] = await db
      .select()
      .from(incomingEvents)
      .where(eq(incomingEvents.id, incomingId));
    expect({
      status: record?.status,
      matched: record?.matchedEventId,
      error: record?.error,
    }).toEqual({
      status: 'PROCESSED',
      matched: keep,
      error: null,
    });
    expect(queuedOnDedupLock).toBe(1);
  });
});
