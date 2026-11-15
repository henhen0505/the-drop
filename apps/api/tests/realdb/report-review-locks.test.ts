import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { and, eq, inArray } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { eventSources } from '../../src/db/schema/event-sources';
import { events } from '../../src/db/schema/events';
import { eventReports } from '../../src/db/schema/reports';
import { mergeEvents } from '../../src/modules/admin/event-merge.service';
import { resolveReports, reviewReport } from '../../src/modules/admin/report-review.service';
import { createReport } from '../../src/modules/reports/report.service';
import { ConflictError, NotFoundError, ValidationError } from '../../src/utils/errors';
import {
  cleanupReportRows,
  holdRowLock,
  insertReportSql,
  makeEvent,
  makeUser,
  openTx,
  outcomeOf,
  seedReport,
  settle,
  settledOrBlocked,
  started,
  tagged,
  waitForBlocked,
  waitPastDeadlockCheck,
  waiterOn,
  within,
} from './reports-harness';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). The P15 review transaction's locks
// (report-review.service.ts applyReview: actor read, report probe, event FOR SHARE, the event's reports FOR
// UPDATE in id order, then the writes) against merges, other reviews and report inserts. Each test names the
// line whose mutation fails it; those mutants were run in a scratch worktree. Reviews are parked in place by a
// raw FOR UPDATE on the reviewing admin's users row: the report UPDATE's reviewed_by FK check queues on it,
// after the event and report locks are taken. No fixed sleeps: every wait is a pg_locks/pg_stat_activity poll.

const RETRY = 'Another change was in progress; retry';
const ALREADY_REVIEWED = 'Report has already been reviewed';
/** filedAtOrBefore for "every OPEN report", as a service-level stand-in for the newest createdAt shown. */
const FAR_FUTURE = '9999-12-31T23:59:59.999999Z';

const dismiss = { status: 'DISMISSED' as const };
const fixed = { status: 'RESOLVED' as const, resolution: 'ALREADY_FIXED' as const };
const merge = (adminId: string, keepEventId: string, mergeEventId: string) =>
  mergeEvents(adminId, { keepEventId, mergeEventId });

async function report(id: string) {
  const [row] = await db.select().from(eventReports).where(eq(eventReports.id, id));
  if (!row) throw new Error(`report ${id} vanished`);
  return row;
}

const reviewAudit = (adminId: string) =>
  db
    .select()
    .from(adminAuditLog)
    .where(
      and(
        eq(adminAuditLog.adminId, adminId),
        inArray(adminAuditLog.action, ['report_resolved', 'report_dismissed']),
      ),
    );

const auditTargets = async (adminId: string) =>
  (await reviewAudit(adminId)).map((row) => row.targetId).sort();

async function eventExists(id: string): Promise<boolean> {
  return (await db.select({ id: events.id }).from(events).where(eq(events.id, id))).length > 0;
}

/**
 * The tables whose rows backend `pid` is queued on. A row-lock waiter takes the tuple lock on the row it
 * wants before it sleeps on the holder's transaction, so pg_locks names the relation.
 */
async function rowWaitRelations(pid: number): Promise<string[]> {
  const { rows } = await pool.query<{ rel: string }>(
    "SELECT DISTINCT relation::regclass::text AS rel FROM pg_locks WHERE pid = $1 AND locktype = 'tuple'",
    [pid],
  );
  return rows.map((row) => row.rel).sort();
}

/** The resolved value, or a failure naming what was thrown instead. */
function valueOf<T>(result: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!result.ok) throw new Error(`expected success, got ${outcomeOf(result)}`);
  return result.value;
}

afterEach(async () => {
  await cleanupReportRows();
});

afterAll(async () => {
  await pool.end();
});

describe('review vs merge on the same event (claims 1 and 4)', () => {
  // Kill: dropping `.for('share')` from the event select (no event lock): the merge then queues on a report
  // row instead (event_reports), behind a review that holds no event lock.
  it('kept side, review first: the merge queues on the event row, then both commit', async () => {
    const [resolver, merger] = [await makeUser('ADMIN'), await makeUser('ADMIN')];
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const onKeep = await seedReport({ eventId: keep, reporterId: await makeUser() });
    const namesMerged = await seedReport({
      eventId: keep,
      reporterId: await makeUser(),
      reason: 'DUPLICATE',
      duplicateOfEventId: merged,
    });
    const onMerged = await seedReport({ eventId: merged, reporterId: await makeUser() });

    const holder = await holdRowLock('users', resolver);
    let review: Promise<unknown> | undefined;
    let run: Promise<unknown> | undefined;
    let mergeWaitsOn: string[] = [];
    try {
      review = started(
        resolveReports(resolver, { eventId: keep, filedAtOrBefore: FAR_FUTURE, ...dismiss }),
      );
      const reviewPid = await waiterOn(holder.pid);
      run = started(merge(merger, keep, merged));
      const mergePid = await waiterOn(reviewPid);
      mergeWaitsOn = await rowWaitRelations(mergePid);
      await holder.commit();
      await within(Promise.allSettled([review, run]), 10_000, 'review and merge');
    } finally {
      await holder.abandon();
      await Promise.allSettled([review, run]);
    }

    expect(mergeWaitsOn).toEqual(['events']);
    const reviewed = valueOf(await settle(review!)) as { reportIds: string[] };
    expect([...reviewed.reportIds].sort()).toEqual([onKeep, namesMerged].sort());
    expect(outcomeOf(await settle(run!))).toBe('ok');
    expect(await report(namesMerged)).toMatchObject({
      eventId: keep,
      status: 'DISMISSED',
      reviewedBy: resolver,
      duplicateOfEventId: null,
    });
    expect(await report(onMerged)).toMatchObject({ eventId: keep, status: 'OPEN' });
  });

  // Kill: the reports locked before the event (step 4 moved above step 3). The review then holds the kept
  // event's reports while it waits for the event, merge step 1 queues on one of them, and with the review past
  // its own deadlock check the merge is the 40P01 victim (409), so EVENT_MERGED then has no merge to point at.
  it('kept side, merge first: the review waits on the event holding no report, then closes what is still OPEN as EVENT_MERGED', async () => {
    const [resolver, merger] = [await makeUser('ADMIN'), await makeUser('ADMIN')];
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const onKeep = await seedReport({ eventId: keep, reporterId: await makeUser() });
    const namesMerged = await seedReport({
      eventId: keep,
      reporterId: await makeUser(),
      reason: 'DUPLICATE',
      duplicateOfEventId: merged,
    });
    const onMerged = await seedReport({ eventId: merged, reporterId: await makeUser() });
    // Parks the merge after both event locks and before its report steps: its event_sources repoint
    // queues on this row.
    await db
      .insert(eventSources)
      .values({ eventId: merged, sourceType: 'TICKETMASTER', externalId: tagged('src') });

    const holder = await openTx();
    let review: Promise<unknown> | undefined;
    let run: Promise<unknown> | undefined;
    let reviewWaitsOn: string[] = [];
    try {
      await holder.client.query('SELECT id FROM event_sources WHERE event_id = $1 FOR UPDATE', [
        merged,
      ]);
      run = started(merge(merger, keep, merged));
      const mergePid = await waiterOn(holder.pid);
      review = started(
        resolveReports(resolver, {
          eventId: keep,
          filedAtOrBefore: FAR_FUTURE,
          status: 'RESOLVED',
          resolution: 'EVENT_MERGED',
        }),
      );
      const reviewPid = await waiterOn(mergePid);
      reviewWaitsOn = await rowWaitRelations(reviewPid);
      await waitPastDeadlockCheck(reviewPid);
      await holder.commit();
      await within(Promise.allSettled([review, run]), 15_000, 'review and merge');
    } finally {
      await holder.abandon();
      await Promise.allSettled([review, run]);
    }

    expect(reviewWaitsOn).toEqual(['events']);
    expect(outcomeOf(await settle(run!))).toBe('ok');
    const reviewed = valueOf(await settle(review!)) as { reportIds: string[] };
    expect([...reviewed.reportIds].sort()).toEqual([onKeep, onMerged].sort());
    expect(await report(namesMerged)).toMatchObject({
      status: 'RESOLVED',
      resolution: 'EVENT_MERGED',
      reviewedBy: merger,
    });
    for (const id of [onKeep, onMerged]) {
      expect(await report(id)).toMatchObject({
        eventId: keep,
        status: 'RESOLVED',
        resolution: 'EVENT_MERGED',
        reviewedBy: resolver,
      });
    }
  });

  // Kill: dropping `.for('share')` from the event select: the merge then gets the merged event and queues at
  // step 4 on the report row (event_reports).
  it('merged side, review first: the merge queues on the event row; the closed report then moves with it', async () => {
    const [resolver, merger] = [await makeUser('ADMIN'), await makeUser('ADMIN')];
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const onMerged = await seedReport({ eventId: merged, reporterId: await makeUser() });

    const holder = await holdRowLock('users', resolver);
    let review: Promise<unknown> | undefined;
    let run: Promise<unknown> | undefined;
    let mergeWaitsOn: string[] = [];
    try {
      review = started(reviewReport(onMerged, resolver, fixed));
      const reviewPid = await waiterOn(holder.pid);
      run = started(merge(merger, keep, merged));
      const mergePid = await waiterOn(reviewPid);
      mergeWaitsOn = await rowWaitRelations(mergePid);
      await holder.commit();
      await within(Promise.allSettled([review, run]), 10_000, 'review and merge');
    } finally {
      await holder.abandon();
      await Promise.allSettled([review, run]);
    }

    expect(mergeWaitsOn).toEqual(['events']);
    expect(outcomeOf(await settle(review!))).toBe('ok');
    expect(outcomeOf(await settle(run!))).toBe('ok');
    expect(await eventExists(merged)).toBe(false);
    expect(await report(onMerged)).toMatchObject({
      eventId: keep,
      status: 'RESOLVED',
      resolution: 'ALREADY_FIXED',
      reviewedBy: resolver,
    });
  });

  // Claim 4, single. Kills: the missing-event branch after the event select (`if (!event) { if single ->
  // ConflictError(RETRY) ... }`) -> a 404 "Report not found"; and the reports locked before the event, as above
  // (the review holds the report, step 4 queues on it, the merge is the 40P01 victim and the review succeeds).
  it('merged side, merge first: a PATCH queued behind the merge finds the event gone, 409 retry, nothing written', async () => {
    const [resolver, merger] = [await makeUser('ADMIN'), await makeUser('ADMIN')];
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const onMerged = await seedReport({ eventId: merged, reporterId: await makeUser() });

    // Parks the merge right after its merged-event FOR UPDATE, at the kept-event lock.
    const holder = await holdRowLock('events', keep, 'NO KEY UPDATE');
    let review: Promise<unknown> | undefined;
    let run: Promise<unknown> | undefined;
    let reviewWaitsOn: string[] = [];
    try {
      run = started(merge(merger, keep, merged));
      const mergePid = await waiterOn(holder.pid);
      review = started(reviewReport(onMerged, resolver, fixed));
      const reviewPid = await waiterOn(mergePid);
      reviewWaitsOn = await rowWaitRelations(reviewPid);
      await waitPastDeadlockCheck(reviewPid);
      await holder.commit();
      await within(Promise.allSettled([review, run]), 15_000, 'review and merge');
    } finally {
      await holder.abandon();
      await Promise.allSettled([review, run]);
    }

    expect(reviewWaitsOn).toEqual(['events']);
    expect(outcomeOf(await settle(run!))).toBe('ok');
    const reviewed = await settle(review!);
    expect(reviewed.ok ? 'reviewed' : reviewed.error).toBeInstanceOf(ConflictError);
    expect((reviewed as { error: Error }).error.message).toBe(RETRY);
    expect(await eventExists(merged)).toBe(false);
    expect(await report(onMerged)).toMatchObject({
      eventId: keep,
      status: 'OPEN',
      reviewedBy: null,
    });
    expect(await reviewAudit(resolver)).toHaveLength(0);
  });

  // Claim 4, bulk. Kills: the missing-event branch (bulk -> NotFoundError) -> a 200 with resolvedCount 0; and
  // the reports locked before the event, as above.
  it('merged side, merge first: a bulk queued behind the merge finds the event gone, 404, nothing written', async () => {
    const [resolver, merger] = [await makeUser('ADMIN'), await makeUser('ADMIN')];
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const onMerged = await seedReport({ eventId: merged, reporterId: await makeUser() });

    const holder = await holdRowLock('events', keep, 'NO KEY UPDATE');
    let review: Promise<unknown> | undefined;
    let run: Promise<unknown> | undefined;
    try {
      run = started(merge(merger, keep, merged));
      const mergePid = await waiterOn(holder.pid);
      review = started(
        resolveReports(resolver, { eventId: merged, filedAtOrBefore: FAR_FUTURE, ...fixed }),
      );
      const reviewPid = await waiterOn(mergePid);
      await waitPastDeadlockCheck(reviewPid);
      await holder.commit();
      await within(Promise.allSettled([review, run]), 15_000, 'review and merge');
    } finally {
      await holder.abandon();
      await Promise.allSettled([review, run]);
    }

    expect(outcomeOf(await settle(run!))).toBe('ok');
    const reviewed = await settle(review!);
    expect(reviewed.ok ? 'reviewed' : reviewed.error).toBeInstanceOf(NotFoundError);
    expect((reviewed as { error: Error }).error.message).toBe('Event not found');
    expect(await report(onMerged)).toMatchObject({ eventId: keep, status: 'OPEN' });
    expect(await reviewAudit(resolver)).toHaveLength(0);
  });
});

describe('merge step 5 vs a bulk review on a third event (claim 1 restated, LR-3 T-A / W-1)', () => {
  // Third event T has OPEN DUPLICATE reports low < high (by id), both naming the merged event, with `high`
  // first on the heap, so a bare UPDATE visits it before `low`. Post-fix, merge step 5 locks these rows
  // ORDER BY id before its UPDATE, the same order the bulk uses, so whichever of the two reaches `low` second
  // queues there holding none of T's reports, and both complete with T's reports naming the kept event.
  // A raw FOR KEY SHARE parks the bulk on one row:
  //  - on `high`: the bulk holds `low` and waits for `high`. KEY SHARE does not stop a plain UPDATE that leaves
  //    the key alone. Kill: removing the ordered select. The bare UPDATE then takes `high` and queues on `low`,
  //    the bulk then queues on `high`: a real 40P01.
  //  - on `low`: the bulk holds nothing and waits for `low`. Kill: sorting the ordered select DESC. The merge
  //    then takes `high` and queues on `low` behind the bulk, which wants `high` next: a real 40P01.
  // The `high` pair forces each victim in turn (the merge's wait on `low` predates the cycle, so letting it pass
  // its deadlock check first makes the bulk the victim, and not doing so makes the merge the victim). On `low`
  // both start fresh waits once the bulk takes `low`, so whichever sleeps first is the victim (the bulk, so far).
  async function setup() {
    const [resolver, merger] = [await makeUser('ADMIN'), await makeUser('ADMIN')];
    const [keep, merged, third] = [await makeEvent(), await makeEvent(), await makeEvent()];
    const [low, high] = [randomUUID(), randomUUID()].sort() as [string, string];
    for (const id of [high, low]) {
      await db.insert(eventReports).values({
        id,
        eventId: third,
        reporterId: await makeUser(),
        reason: 'DUPLICATE',
        duplicateOfEventId: merged,
        eventSnapshot: { title: 'seeded' },
      });
    }
    const { rows } = await pool.query<{ highFirst: boolean }>(
      'SELECT (SELECT ctid FROM event_reports WHERE id = $1) < (SELECT ctid FROM event_reports WHERE id = $2) AS "highFirst"',
      [high, low],
    );
    return { resolver, merger, keep, merged, third, low, high, highFirst: rows[0]!.highFirst };
  }

  async function race(
    s: Awaited<ReturnType<typeof setup>>,
    parkedOn: 'low' | 'high',
    beforeRelease: (mergePid: number) => Promise<unknown>,
  ) {
    const holder = await openTx();
    let review: Promise<unknown> | undefined;
    let run: Promise<unknown> | undefined;
    let mergeWaitsOn: string[] = [];
    try {
      await holder.client.query('SELECT id FROM event_reports WHERE id = $1 FOR KEY SHARE', [
        s[parkedOn],
      ]);
      review = started(
        resolveReports(s.resolver, { eventId: s.third, reportIds: [s.low, s.high], ...dismiss }),
      );
      const reviewPid = await waiterOn(holder.pid);
      run = started(merge(s.merger, s.keep, s.merged));
      const mergePid = await waiterOn(reviewPid); // step 5, queued on `low` behind the bulk
      mergeWaitsOn = await rowWaitRelations(mergePid);
      await beforeRelease(mergePid);
      await holder.commit();
      await within(Promise.allSettled([review, run]), 15_000, 'review and merge');
    } finally {
      await holder.abandon();
      await Promise.allSettled([review, run]);
    }
    return { mergeWaitsOn, reviewed: await settle(review!), merged: await settle(run!) };
  }

  async function expectBothCommitted(
    s: Awaited<ReturnType<typeof setup>>,
    result: Awaited<ReturnType<typeof race>>,
  ) {
    expect(s.highFirst).toBe(true); // precondition: the heap order this test relies on
    expect(result.mergeWaitsOn).toEqual(['event_reports']);
    // One string, so a failure names each side's outcome (a 409 victim vs a 500) in its first line.
    expect(`review=${outcomeOf(result.reviewed)} merge=${outcomeOf(result.merged)}`).toBe(
      'review=ok merge=ok',
    );
    expect((valueOf(result.reviewed) as { resolvedCount: number }).resolvedCount).toBe(2);
    for (const id of [s.low, s.high]) {
      expect(await report(id)).toMatchObject({
        eventId: s.third,
        status: 'DISMISSED',
        reviewedBy: s.resolver,
        duplicateOfEventId: s.keep,
      });
    }
  }

  const pastCheck = (mergePid: number) => waitPastDeadlockCheck(mergePid);
  const atOnce = async () => undefined;

  it('bulk parked on `high` holding `low`, merge past its deadlock check (the bulk would be the victim): both commit', async () => {
    const s = await setup();
    await expectBothCommitted(s, await race(s, 'high', pastCheck));
  });

  it('bulk parked on `high` holding `low`, released at once (the merge would be the victim): both commit', async () => {
    const s = await setup();
    await expectBothCommitted(s, await race(s, 'high', atOnce));
  });

  it('bulk parked on `low` holding nothing: both commit', async () => {
    const s = await setup();
    await expectBothCommitted(s, await race(s, 'low', atOnce));
  });
});

describe('concurrent reviews of the same reports (claim 2)', () => {
  async function threeReports() {
    const [first, second] = [await makeUser('ADMIN'), await makeUser('ADMIN')];
    const event = await makeEvent();
    const ids = [
      await seedReport({ eventId: event, reporterId: await makeUser() }),
      await seedReport({ eventId: event, reporterId: await makeUser() }),
      await seedReport({ eventId: event, reporterId: await makeUser() }),
    ];
    return { first, second, event, ids };
  }

  // Kill: dropping `.for('update')` from the report select: the PATCH reads the report as OPEN, its UPDATE
  // then waits, finds it closed, and the row-count guard throws a plain Error (a 500).
  it('bulk first, PATCH of one of its reports second: the PATCH waits, then gets 409 already reviewed', async () => {
    const { first, second, event, ids } = await threeReports();
    const holder = await holdRowLock('users', first);
    let bulk: Promise<unknown> | undefined;
    let patch: Promise<unknown> | undefined;
    let patchWaitsOn: string[] = [];
    try {
      bulk = started(resolveReports(first, { eventId: event, reportIds: ids, ...fixed }));
      const bulkPid = await waiterOn(holder.pid);
      patch = started(reviewReport(ids[1]!, second, dismiss));
      patchWaitsOn = await rowWaitRelations(await waiterOn(bulkPid));
      await holder.commit();
      await within(Promise.allSettled([bulk, patch]), 10_000, 'bulk and patch');
    } finally {
      await holder.abandon();
      await Promise.allSettled([bulk, patch]);
    }

    expect(patchWaitsOn).toEqual(['event_reports']);
    const done = valueOf(await settle(bulk!)) as { resolvedCount: number; reportIds: string[] };
    expect({ n: done.resolvedCount, ids: [...done.reportIds].sort() }).toEqual({
      n: 3,
      ids: [...ids].sort(),
    });
    const patched = await settle(patch!);
    expect(patched.ok ? 'patched' : patched.error).toBeInstanceOf(ConflictError);
    expect((patched as { error: Error }).error.message).toBe(ALREADY_REVIEWED);
    expect(await report(ids[1]!)).toMatchObject({ status: 'RESOLVED', reviewedBy: first });
    expect(await auditTargets(first)).toEqual([...ids].sort());
    expect(await reviewAudit(second)).toHaveLength(0);
  });

  // Kill: dropping `.for('update')`, as above: the bulk's UPDATE then changes 2 rows of the 3 it read, and the
  // row-count guard throws (a 500).
  it('PATCH first, default bulk second: the bulk waits, skips the closed report and counts only what it changed', async () => {
    const { first, second, event, ids } = await threeReports();
    const holder = await holdRowLock('users', first);
    let bulk: Promise<unknown> | undefined;
    let patch: Promise<unknown> | undefined;
    try {
      patch = started(reviewReport(ids[1]!, first, dismiss));
      const patchPid = await waiterOn(holder.pid);
      bulk = started(
        resolveReports(second, { eventId: event, filedAtOrBefore: FAR_FUTURE, ...fixed }),
      );
      await waiterOn(patchPid);
      await holder.commit();
      await within(Promise.allSettled([bulk, patch]), 10_000, 'bulk and patch');
    } finally {
      await holder.abandon();
      await Promise.allSettled([bulk, patch]);
    }

    expect(outcomeOf(await settle(patch!))).toBe('ok');
    const done = valueOf(await settle(bulk!)) as { resolvedCount: number; reportIds: string[] };
    const others = [ids[0]!, ids[2]!].sort();
    expect({ n: done.resolvedCount, ids: [...done.reportIds].sort() }).toEqual({
      n: 2,
      ids: others,
    });
    expect(await report(ids[1]!)).toMatchObject({ status: 'DISMISSED', reviewedBy: first });
    expect(await auditTargets(first)).toEqual([ids[1]!]);
    expect(await auditTargets(second)).toEqual(others);
  });

  // Kill: dropping `.for('update')`, as above (a 500). With the lock gone the UPDATE's own `status = 'OPEN'`
  // is what keeps the shared report from being changed twice; with the lock in place it is never reached.
  it('two bulks on overlapping reportIds: each report changes once, the second counts only its new one', async () => {
    const { first, second, event, ids } = await threeReports();
    const [a, b, c] = ids as [string, string, string];
    const holder = await holdRowLock('users', first);
    let one: Promise<unknown> | undefined;
    let two: Promise<unknown> | undefined;
    try {
      one = started(resolveReports(first, { eventId: event, reportIds: [a, b], ...fixed }));
      const onePid = await waiterOn(holder.pid);
      two = started(resolveReports(second, { eventId: event, reportIds: [b, c], ...dismiss }));
      await waiterOn(onePid);
      await holder.commit();
      await within(Promise.allSettled([one, two]), 10_000, 'both bulks');
    } finally {
      await holder.abandon();
      await Promise.allSettled([one, two]);
    }

    expect(valueOf(await settle(one!))).toMatchObject({ resolvedCount: 2 });
    expect(valueOf(await settle(two!))).toEqual({ resolvedCount: 1, reportIds: [c] });
    expect(await report(b)).toMatchObject({ status: 'RESOLVED', reviewedBy: first });
    expect(await report(c)).toMatchObject({ status: 'DISMISSED', reviewedBy: second });
    expect(await auditTargets(first)).toEqual([a, b].sort());
    expect(await auditTargets(second)).toEqual([c]);
  });

  // Kill: `.for('share')` -> `.for('update')` on the event select: the second bulk then queues on the event.
  it('two bulks on disjoint reports of one event run side by side: the event lock is shared', async () => {
    const { first, second, event, ids } = await threeReports();
    const holder = await holdRowLock('users', first);
    let one: Promise<unknown> | undefined;
    let two: Promise<unknown> | undefined;
    let race = '';
    try {
      one = started(resolveReports(first, { eventId: event, reportIds: [ids[0]!], ...dismiss }));
      await waiterOn(holder.pid);
      two = started(resolveReports(second, { eventId: event, reportIds: [ids[1]!], ...dismiss }));
      race = await settledOrBlocked(two, 2);
      await holder.commit();
      await within(Promise.allSettled([one, two]), 10_000, 'both bulks');
    } finally {
      await holder.abandon();
      await Promise.allSettled([one, two]);
    }

    expect(race).toBe('settled');
    expect(valueOf(await settle(one!))).toMatchObject({ resolvedCount: 1 });
    expect(valueOf(await settle(two!))).toMatchObject({ resolvedCount: 1 });
  });

  // Kill: dropping `eq(eventReports.eventId, eventId)` from the explicit-ids branch: the bulk then locks (here,
  // waits on) the other event's report, and would close it.
  it("a reportIds list naming another event's report is a 400 that never locks that report", async () => {
    const admin = await makeUser('ADMIN');
    const [event, other] = [await makeEvent(), await makeEvent()];
    const mine = await seedReport({ eventId: event, reporterId: await makeUser() });
    const foreign = await seedReport({ eventId: other, reporterId: await makeUser() });

    const holder = await openTx();
    let bulk: Promise<unknown> | undefined;
    let race = '';
    try {
      await holder.client.query('SELECT id FROM event_reports WHERE id = $1 FOR UPDATE', [foreign]);
      bulk = started(
        resolveReports(admin, { eventId: event, reportIds: [mine, foreign], ...dismiss }),
      );
      race = await settledOrBlocked(bulk, 1);
    } finally {
      await holder.abandon();
      await Promise.allSettled([bulk]);
    }

    expect(race).toBe('settled');
    const result = await settle(bulk!);
    expect(result.ok ? 'ok' : result.error).toBeInstanceOf(ValidationError);
    expect((result as { error: ValidationError }).error.details).toEqual({ field: 'reportIds' });
    expect((await report(mine)).status).toBe('OPEN');
    expect((await report(foreign)).status).toBe('OPEN');
  });
});

describe('two bulks lock in id order whatever their plans (claim 3)', () => {
  // On a populated, analyzed event_reports the two lock statements get different plans: explicit ids walk
  // idx_event_reports_event (created_at DESC), the bounded default walks idx_event_reports_open (created_at
  // ASC). Without the ORDER BY each would lock in its index order, opposite to the other. The precondition
  // below checks the planner still does that (without it this test could not tell). Ids are chosen so the
  // newest report has the lowest id.
  // Kill: removing `.orderBy(asc(eventReports.id))` from the report select: a real 40P01, one bulk gets 409.
  it('an explicit-ids bulk and a default bulk over the same reports: no deadlock, each report changes once', async () => {
    const [first, second] = [await makeUser('ADMIN'), await makeUser('ADMIN')];
    const event = await makeEvent();
    const filler = await makeEvent();
    const fillerReporter = await makeUser();
    const [newest, middle, oldest] = [randomUUID(), randomUUID(), randomUUID()].sort() as [
      string,
      string,
      string,
    ];
    const base = Date.parse('2031-01-01T00:00:00Z');
    for (const [i, id] of [oldest, middle, newest].entries()) {
      await db.insert(eventReports).values({
        id,
        eventId: event,
        reporterId: await makeUser(),
        reason: 'SPAM',
        eventSnapshot: { title: 'seeded' },
        createdAt: new Date(base + i * 1000),
      });
    }

    try {
      await pool.query(
        'INSERT INTO event_reports (event_id, reporter_id, reason, event_snapshot, status, reviewed_at) ' +
          "SELECT $1, $2, 'SPAM', '{}'::jsonb, 'DISMISSED', now() FROM generate_series(1, 5000)",
        [filler, fillerReporter],
      );
      // Index files never shrink, so a partial OPEN index bloated by an earlier test (T-C files 13,200 OPEN
      // reports) looks costly to the planner for good. Rebuilt, both indexes are their live size, as in a
      // database where nearly every report is closed.
      await pool.query('REINDEX INDEX idx_event_reports_open');
      await pool.query('REINDEX INDEX idx_event_reports_event');
      await pool.query('ANALYZE event_reports');

      // Precondition: the statements as the service sends them, minus the ORDER BY, lock in opposite orders.
      const probe = await openTx();
      let explicitOrder: string[] = [];
      let defaultOrder: string[] = [];
      try {
        explicitOrder = (
          await probe.client.query<{ id: string }>(
            'SELECT id FROM event_reports WHERE (event_id = $1 AND id IN ($2, $3)) FOR UPDATE',
            [event, newest, middle],
          )
        ).rows.map((row) => row.id);
        defaultOrder = (
          await probe.client.query<{ id: string }>(
            'SELECT id FROM event_reports ' +
              "WHERE (event_id = $1 AND status = 'OPEN' AND created_at <= $2::timestamptz) FOR UPDATE",
            [event, FAR_FUTURE],
          )
        ).rows.map((row) => row.id);
      } finally {
        await probe.abandon();
      }
      expect({ explicitOrder, defaultOrder }).toEqual({
        explicitOrder: [newest, middle],
        defaultOrder: [oldest, middle, newest],
      });

      // `newest` (lowest id) is held: in id order both bulks queue on it first, holding nothing.
      const holder = await openTx();
      let one: Promise<unknown> | undefined;
      let two: Promise<unknown> | undefined;
      try {
        await holder.client.query('SELECT id FROM event_reports WHERE id = $1 FOR UPDATE', [
          newest,
        ]);
        one = started(
          resolveReports(first, { eventId: event, reportIds: [newest, middle], ...dismiss }),
        );
        await waiterOn(holder.pid);
        two = started(
          resolveReports(second, { eventId: event, filedAtOrBefore: FAR_FUTURE, ...dismiss }),
        );
        await waitForBlocked(2);
        await holder.commit();
        await within(Promise.allSettled([one, two]), 15_000, 'both bulks');
      } finally {
        await holder.abandon();
        await Promise.allSettled([one, two]);
      }

      expect(`one=${outcomeOf(await settle(one!))} two=${outcomeOf(await settle(two!))}`).toBe(
        'one=ok two=ok',
      );
      expect(valueOf(await settle(two!))).toEqual({ resolvedCount: 1, reportIds: [oldest] });
      expect(await auditTargets(first)).toEqual([newest, middle].sort());
      expect(await auditTargets(second)).toEqual([oldest]);
    } finally {
      await db.delete(eventReports).where(eq(eventReports.eventId, filler));
      await pool.query('REINDEX INDEX idx_event_reports_event');
      await pool.query('ANALYZE event_reports');
    }
  });
});

describe('review vs report inserts on the same event (claim 11)', () => {
  // Kill: `.for('share')` -> `.for('update')` on the event select: the insert's FK KEY SHARE then queues.
  it('a createReport on the event completes while a review holds the event and its reports', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const open = await seedReport({ eventId: event, reporterId: await makeUser() });
    const newcomer = await makeUser();

    const holder = await holdRowLock('users', admin);
    let review: Promise<unknown> | undefined;
    let create: Promise<unknown> | undefined;
    let race = '';
    try {
      review = started(
        resolveReports(admin, { eventId: event, filedAtOrBefore: FAR_FUTURE, ...dismiss }),
      );
      await waiterOn(holder.pid);
      create = started(createReport(newcomer, event, { reason: 'SPAM' }));
      race = await settledOrBlocked(create, 2);
      await holder.commit();
      await within(Promise.allSettled([review, create]), 10_000, 'review and create');
    } finally {
      await holder.abandon();
      await Promise.allSettled([review, create]);
    }

    expect(race).toBe('settled');
    const created = valueOf(await settle(create!)) as { id: string };
    expect(valueOf(await settle(review!))).toEqual({ resolvedCount: 1, reportIds: [open] });
    expect(await report(created.id)).toMatchObject({ status: 'OPEN' });
  });

  // An observation of the no-500, no-deadlock claim; no P15 line decides it (the wait is the partial unique
  // index's, on the review's uncommitted UPDATE of the reporter's report).
  it('a reporter whose OPEN report is being closed files again: createReport gets 409 naming it; an insert past the pre-check waits, then lands', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const reporter = await makeUser();
    const closing = await seedReport({ eventId: event, reporterId: reporter });

    const holder = await holdRowLock('users', admin);
    const raw = await openTx();
    let review: Promise<unknown> | undefined;
    let create: Promise<unknown> | undefined;
    let insert: Promise<unknown> | undefined;
    try {
      review = started(reviewReport(closing, admin, fixed));
      const reviewPid = await waiterOn(holder.pid);
      create = started(createReport(reporter, event, { reason: 'SPAM' }));
      await within(
        create.catch(() => undefined),
        10_000,
        'createReport',
      );
      insert = started(raw.client.query(insertReportSql, [event, reporter, 'SCAM', null]));
      await waiterOn(reviewPid); // the raw insert, on the unique index entry the review is closing
      await holder.commit();
      await within(
        insert.catch(() => undefined),
        10_000,
        'raw insert',
      );
      await raw.commit();
      await within(Promise.allSettled([review]), 10_000, 'review');
    } finally {
      await holder.abandon();
      await raw.abandon();
      await Promise.allSettled([review, create, insert]);
    }

    expect(outcomeOf(await settle(review!))).toBe('ok');
    const created = await settle(create!);
    expect(created.ok ? 'created' : created.error).toBeInstanceOf(ConflictError);
    expect((created as { error: ConflictError }).error.details).toEqual({ reportId: closing });
    expect(outcomeOf(await settle(insert!))).toBe('ok');
    const rows = await db.select().from(eventReports).where(eq(eventReports.reporterId, reporter));
    expect(rows.map((row) => [row.reason, row.status]).sort()).toEqual(
      [
        ['SCAM', 'OPEN'],
        ['WRONG_VENUE', 'RESOLVED'],
      ].sort(),
    );
  });

  // Kill: `.for('share')` -> `.for('update')` on the event select: the bulk then waits for the insert's KEY
  // SHARE and, once it commits, closes the new report as well.
  it('an insert in flight does not hold up a bulk review, which closes only committed reports', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const open = await seedReport({ eventId: event, reporterId: await makeUser() });
    const newcomer = await makeUser();

    const inserter = await openTx();
    let review: Promise<unknown> | undefined;
    let race = '';
    let filed = '';
    try {
      const { rows } = await inserter.client.query<{ id: string }>(insertReportSql, [
        event,
        newcomer,
        'SPAM',
        null,
      ]);
      filed = rows[0]!.id;
      review = started(
        resolveReports(admin, { eventId: event, filedAtOrBefore: FAR_FUTURE, ...dismiss }),
      );
      race = await settledOrBlocked(review, 1);
      await inserter.commit();
      await within(Promise.allSettled([review]), 10_000, 'review');
    } finally {
      await inserter.abandon();
      await Promise.allSettled([review]);
    }

    expect(race).toBe('settled');
    expect(valueOf(await settle(review!))).toEqual({ resolvedCount: 1, reportIds: [open] });
    expect(await report(filed)).toMatchObject({ status: 'OPEN' });
  });
});
