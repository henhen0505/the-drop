import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client, Pool } from 'pg';
import supertest from 'supertest';
import { createApp } from '../../src/app';
import { db, pool } from '../../src/db/client';
import { events } from '../../src/db/schema/events';
import { notificationPreferences, notifications } from '../../src/db/schema/notifications';
import { eventReports } from '../../src/db/schema/reports';
import { users } from '../../src/db/schema/users';
import { handleNotificationDispatch } from '../../src/jobs/handlers/notification-dispatch';
import { updateAdminEvent } from '../../src/modules/admin/admin-event.service';
import { mergeEvents } from '../../src/modules/admin/event-merge.service';
import { resolveReports, reviewReport } from '../../src/modules/admin/report-review.service';
import { signAccessToken } from '../../src/modules/auth/auth.service';
import { scanReportReviews } from '../../src/modules/notifications/notification-triggers';
import { createReport } from '../../src/modules/reports/report.service';
import { updateNotificationPreferences } from '../../src/modules/users/user.service';
import { pgErrorCode, pgErrorConstraint } from '../../src/utils/pg-error';
import {
  cleanupReportRows,
  holdRowLock,
  openTx,
  makeEvent,
  makeUser,
  outcomeOf,
  pollCount,
  settle,
  started,
  tagged,
  waitForBlocked,
  within,
} from './reports-harness';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). The REPORT_REVIEWED scan (P16) against
// reports closed by the real services: P15's reviewReport, P14's mergeEvents, and admin event edits. Also the
// reportUpdates preference through the users API, the dedup index under two concurrent scans, and migration 0015.
// The scan reads every closed report, so assertions look at the reporters created here. Rows carry the harness
// PREFIX and are deleted afterwards. Each test that names a kill-line had that line mutated in a scratch
// worktree and was watched failing.

const app = createApp();
// Kept before any spy replaces it (R9 and R18 wrap it).
const originalQuery = Client.prototype.query;
const MIGRATIONS = path.resolve(__dirname, '../../src/db/migrations');

type Reason = (typeof eventReports.$inferInsert)['reason'];
type Resolution = NonNullable<(typeof eventReports.$inferInsert)['resolution']>;

const GENERIC_TITLE = 'Thanks for your report';
const DISMISSED_BODY = "We reviewed the listing and didn't make any changes.";
const MERGED_DUPLICATE_BODY = 'The duplicate listings were combined into one.';
const MERGED_OTHER_BODY = 'This listing was combined with another listing for the same event.';
const CONSOLIDATED_NOTE = 'Consolidated after event merge';
/** A filedAtOrBefore bound past every report, for a resolve-all through the service. */
const FAR_FUTURE = '9999-12-31T23:59:59.999999Z';

/** Notifications of this type for one user (by type, not key prefix, so a mangled key still shows up). */
const reviewedFor = (userId: string) =>
  db
    .select()
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.type, 'REPORT_REVIEWED')));

async function only(userId: string) {
  const rows = await reviewedFor(userId);
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

async function report(id: string) {
  const [row] = await db.select().from(eventReports).where(eq(eventReports.id, id));
  if (!row) throw new Error(`report ${id} vanished`);
  return row;
}

async function eventRow(id: string) {
  const [row] = await db.select().from(events).where(eq(events.id, id));
  if (!row) throw new Error(`event ${id} vanished`);
  return row;
}

async function fileReport(
  reporterId: string,
  eventId: string,
  reason: Reason,
  duplicateOfEventId?: string,
): Promise<string> {
  const view = await createReport(reporterId, eventId, { reason, duplicateOfEventId });
  return view.id;
}

/** A closed report written directly, with reviewed_at given as a SQL expression. */
async function closedReport(opts: {
  reporterId: string;
  eventId: string;
  reviewedAt: SQL;
  status?: 'RESOLVED' | 'DISMISSED';
  resolution?: Resolution;
  reason?: Reason;
  snapshot?: Record<string, unknown>;
}): Promise<string> {
  const status = opts.status ?? 'RESOLVED';
  const [row] = await db
    .insert(eventReports)
    .values({
      eventId: opts.eventId,
      reporterId: opts.reporterId,
      reason: opts.reason ?? 'WRONG_VENUE',
      eventSnapshot: opts.snapshot ?? { title: tagged('snapshot') },
      status,
      resolution: status === 'RESOLVED' ? (opts.resolution ?? 'ALREADY_FIXED') : null,
      reviewedAt: opts.reviewedAt as never,
    })
    .returning({ id: eventReports.id });
  if (!row) throw new Error('report insert returned no row');
  return row.id;
}

/** An admin edit through the real service (writes the update_event audit row EVENT_UPDATED looks for). */
async function editEvent(
  adminId: string,
  eventId: string,
  fields: { title?: string; status?: 'DRAFT' | 'CANCELLED' },
) {
  await updateAdminEvent(adminId, eventId, {
    expectedUpdatedAt: (await eventRow(eventId)).updatedAt,
    ...fields,
  });
}

/**
 * Merge writes reviewed_at from the app clock (new Date()), and the scan skips rows with reviewed_at > now(). When
 * this host's clock runs ahead of the database's (Docker's VM drifts by up to a second), a scan straight after a
 * merge skips the row until the next run. Waits, on the database clock, until these merge-closed rows are due.
 */
const mergeReviewDue = (...reportIds: string[]) =>
  pollCount(
    'SELECT count(*)::int AS n FROM event_reports WHERE id = ANY($1::uuid[]) AND reviewed_at <= now()',
    [reportIds],
    reportIds.length,
    'merge-closed reports due on the database clock',
  );

const prefsRow = async (userId: string) =>
  (
    await db
      .select()
      .from(notificationPreferences)
      .where(eq(notificationPreferences.userId, userId))
  )[0];

const bearer = (userId: string) =>
  `Bearer ${signAccessToken({ sub: userId, email: `${userId}@example.test`, role: 'USER' })}`;

afterEach(async () => {
  // notifications and notification_preferences cascade with the users.
  await cleanupReportRows();
});

afterAll(async () => {
  await pool.end();
});

describe('REPORT_REVIEWED scan window and status (claims 1, 2)', () => {
  it('notifies a report closed through reviewReport once, keyed REPORT_REVIEWED:<id>, with exactly { reportId, eventId }', async () => {
    const admin = await makeUser('ADMIN');
    const reporter = await makeUser();
    const event = await makeEvent();
    const { title } = await eventRow(event);
    const id = await fileReport(reporter, event, 'WRONG_VENUE');
    await reviewReport(id, admin, { status: 'RESOLVED', resolution: 'ALREADY_FIXED' });

    await scanReportReviews();

    const row = await only(reporter);
    expect(row).toMatchObject({
      type: 'REPORT_REVIEWED',
      title: `Thanks for your report on "${title}"`,
      body: 'The listing had already been corrected.',
      dedupKey: `REPORT_REVIEWED:${id}`,
      readAt: null,
    });
    expect(row.data).toEqual({ reportId: id, eventId: event });
  });

  // Kill-line: `${eventReports.reviewedAt} >= now() - interval '24 hours'`.
  it('notifies reviews 1 h and 23 h old and skips one 25 h old', async () => {
    const event = await makeEvent();
    const [h1, h23, h25] = [await makeUser(), await makeUser(), await makeUser()];
    await closedReport({
      reporterId: h1,
      eventId: event,
      reviewedAt: sql`now() - interval '1 hour'`,
    });
    await closedReport({
      reporterId: h23,
      eventId: event,
      reviewedAt: sql`now() - interval '23 hours'`,
    });
    await closedReport({
      reporterId: h25,
      eventId: event,
      reviewedAt: sql`now() - interval '25 hours'`,
    });

    await scanReportReviews();

    expect(await reviewedFor(h1)).toHaveLength(1);
    expect(await reviewedFor(h23)).toHaveLength(1);
    expect(await reviewedFor(h25)).toHaveLength(0);
  });

  // Kill-line: `${eventReports.reviewedAt} <= now()`. R12: infinity is skipped without failing the scan (P6 parity).
  it('skips a future and an infinity reviewed_at without failing the scan, and sends the future one once it is due', async () => {
    const event = await makeEvent();
    const [due, future, infinite] = [await makeUser(), await makeUser(), await makeUser()];
    await closedReport({ reporterId: due, eventId: event, reviewedAt: sql`now()` });
    const futureId = await closedReport({
      reporterId: future,
      eventId: event,
      reviewedAt: sql`now() + interval '1 hour'`,
    });
    await closedReport({
      reporterId: infinite,
      eventId: event,
      reviewedAt: sql`'infinity'::timestamptz`,
    });

    await expect(scanReportReviews()).resolves.toBeGreaterThanOrEqual(1);

    expect(await reviewedFor(due)).toHaveLength(1);
    expect(await reviewedFor(future)).toHaveLength(0);
    expect(await reviewedFor(infinite)).toHaveLength(0);

    // Skipped, not lost: once its review time has passed, the next scan sends it.
    await db.execute(
      sql`update event_reports set reviewed_at = now() - interval '1 minute' where id = ${futureId}`,
    );
    await scanReportReviews();
    expect(await reviewedFor(future)).toHaveLength(1);
  });

  // Kill-line: inArray(eventReports.status, ['RESOLVED', 'DISMISSED']). Removing it outright is an equivalent
  // mutant (the CHECK below keeps reviewed_at NULL on OPEN rows, so the window already excludes them); narrowing
  // it to RESOLVED is killed by the DISMISSED copy test.
  it('never notifies an OPEN report, and an OPEN report cannot carry a reviewed_at', async () => {
    const reporter = await makeUser();
    const [e1, e2] = [await makeEvent(), await makeEvent()];
    await fileReport(reporter, e1, 'WRONG_VENUE');
    const closed = await closedReport({
      reporterId: reporter,
      eventId: e2,
      status: 'DISMISSED',
      reviewedAt: sql`now()`,
    });

    await scanReportReviews();

    const row = await only(reporter);
    expect(row.data).toEqual({ reportId: closed, eventId: e2 });

    const err = await db
      .execute(
        sql`insert into event_reports (event_id, reporter_id, reason, event_snapshot, status, reviewed_at)
            values (${e2}, ${reporter}, 'WRONG_VENUE', '{}'::jsonb, 'OPEN', now())`,
      )
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect({ code: pgErrorCode(err), constraint: pgErrorConstraint(err) }).toEqual({
      code: '23514',
      constraint: 'chk_event_reports_state',
    });
  });
});

describe('reportUpdates preference (claims 3, 4)', () => {
  // Kill-lines: `if (!preferenceFor(prefs, row.userId).reportUpdates) continue;`, both reportUpdates entries in
  // fetchPreferenceMap, `map.get(userId) ?? DEFAULT_PREFERENCES`, and `reportUpdates: true` in DEFAULT_PREFERENCES.
  it('skips a reporter with reportUpdates off, and notifies one with only reportUpdates on and one with no preferences row', async () => {
    const event = await makeEvent();
    const off = await makeUser();
    await updateNotificationPreferences(off, { reportUpdates: false });
    const onlyThis = await makeUser();
    await updateNotificationPreferences(onlyThis, {
      eventTomorrow: false,
      eventCancelled: false,
      eventRescheduled: false,
      artistNewEvent: false,
      submissionUpdates: false,
      reportUpdates: true,
    });
    const noRow = await makeUser();
    for (const reporterId of [off, onlyThis, noRow]) {
      await closedReport({ reporterId, eventId: event, reviewedAt: sql`now()` });
    }
    expect(await prefsRow(off)).toMatchObject({ reportUpdates: false, eventTomorrow: true });
    expect(await prefsRow(onlyThis)).toMatchObject({
      reportUpdates: true,
      submissionUpdates: false,
    });
    expect(await prefsRow(noRow)).toBeUndefined();

    await scanReportReviews();

    expect(await reviewedFor(off)).toHaveLength(0);
    expect(await reviewedFor(onlyThis)).toHaveLength(1);
    expect(await reviewedFor(noRow)).toHaveLength(1);
    // The scan reads preferences; it never creates the row.
    expect(await prefsRow(noRow)).toBeUndefined();
  });

  // R11 (update branch of the upsert) and the API end of claim 4. Kill-lines: reportUpdates in
  // updateNotificationPrefsSchema and in toNotificationPrefsResponse.
  it('GET creates a row with reportUpdates on, a PATCH without it leaves it alone, and PATCH false/true gates the scan', async () => {
    const user = await makeUser();
    const prefsPath = '/api/v1/users/me/notification-preferences';
    const get = () => supertest(app).get(prefsPath).set('Authorization', bearer(user));
    const patch = (body: object) =>
      supertest(app).patch(prefsPath).set('Authorization', bearer(user)).send(body);

    const created = await get();
    expect(created.status).toBe(200);
    expect(created.body.data).toEqual({
      eventTomorrow: true,
      eventCancelled: true,
      eventRescheduled: true,
      artistNewEvent: true,
      submissionUpdates: true,
      reportUpdates: true,
    });
    expect((await prefsRow(user))?.reportUpdates).toBe(true);

    const other = await patch({ eventTomorrow: false });
    expect(other.status).toBe(200);
    expect(other.body.data).toMatchObject({ eventTomorrow: false, reportUpdates: true });

    const off = await patch({ reportUpdates: false });
    expect(off.status).toBe(200);
    expect(off.body.data).toMatchObject({ eventTomorrow: false, reportUpdates: false });
    expect((await prefsRow(user))?.reportUpdates).toBe(false);

    const unrelated = await patch({ submissionUpdates: false });
    expect(unrelated.body.data).toMatchObject({ submissionUpdates: false, reportUpdates: false });
    expect((await get()).body.data.reportUpdates).toBe(false);

    const event = await makeEvent();
    await closedReport({ reporterId: user, eventId: event, reviewedAt: sql`now()` });
    await scanReportReviews();
    expect(await reviewedFor(user)).toHaveLength(0);

    const on = await patch({ reportUpdates: true });
    expect(on.body.data.reportUpdates).toBe(true);
    await scanReportReviews();
    expect(await reviewedFor(user)).toHaveLength(1);

    expect((await patch({ reportUpdates: 'no' })).status).toBe(400);
  });

  // R11, insert branch: a first-ever PATCH without reportUpdates creates the row with it on.
  it('a first PATCH without reportUpdates creates the row with it on, and a later one keeps it off', async () => {
    const user = await makeUser();
    const prefsPath = '/api/v1/users/me/notification-preferences';
    const patch = (body: object) =>
      supertest(app).patch(prefsPath).set('Authorization', bearer(user)).send(body);
    expect(await prefsRow(user)).toBeUndefined();

    const first = await patch({ artistNewEvent: false });
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ artistNewEvent: false, reportUpdates: true });
    expect(await prefsRow(user)).toMatchObject({ artistNewEvent: false, reportUpdates: true });

    await updateNotificationPreferences(user, { reportUpdates: false });
    const later = await patch({ artistNewEvent: true, eventCancelled: false });
    expect(later.body.data).toMatchObject({ artistNewEvent: true, reportUpdates: false });
    expect(await prefsRow(user)).toMatchObject({ eventCancelled: false, reportUpdates: false });
  });
});

describe('resolution_note and the reviewer never reach the reporter (claim 5)', () => {
  // Kill: resolutionNote selected and copied into the body; reviewedBy selected and put into data.
  it('a P15 note and the merge consolidation note stay out of title, body and data', async () => {
    const admin = await makeUser('ADMIN');
    const [adminRow] = await db.select().from(users).where(eq(users.id, admin));
    const secret = `SECRET_NOTE_${randomUUID()}`;

    const e1 = await makeEvent();
    const reporterA = await makeUser();
    const a = await fileReport(reporterA, e1, 'WRONG_VENUE');
    await reviewReport(a, admin, { status: 'RESOLVED', resolution: 'ALREADY_FIXED', note: secret });

    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const reporterB = await makeUser();
    const bKeep = await fileReport(reporterB, keep, 'WRONG_VENUE');
    const bMerged = await fileReport(reporterB, merged, 'WRONG_DATE_TIME');
    await mergeEvents(admin, { keepEventId: keep, mergeEventId: merged });

    // The notes are really stored, so the checks below aren't vacuous.
    expect(await report(a)).toMatchObject({ resolutionNote: secret, reviewedBy: admin });
    expect(await report(bMerged)).toMatchObject({
      eventId: keep,
      status: 'RESOLVED',
      resolution: 'EVENT_MERGED',
      resolutionNote: CONSOLIDATED_NOTE,
      reviewedBy: admin,
    });
    expect((await report(bKeep)).status).toBe('OPEN');
    await mergeReviewDue(bMerged);

    await scanReportReviews();

    const rowA = await only(reporterA);
    const rowB = await only(reporterB);
    expect(rowA.data).toEqual({ reportId: a, eventId: e1 });
    expect(rowB.data).toEqual({ reportId: bMerged, eventId: keep });
    expect(rowA.body).toBe('The listing had already been corrected.');
    expect(rowB.body).toBe(MERGED_OTHER_BODY);
    for (const row of [rowA, rowB]) {
      const stored = [row.title, row.body ?? '', JSON.stringify(row.data), JSON.stringify(row)];
      for (const text of stored) {
        expect(text).not.toContain(secret);
        expect(text).not.toContain('SECRET_NOTE_');
        expect(text).not.toContain(CONSOLIDATED_NOTE);
        expect(text).not.toContain(admin);
        expect(text).not.toContain(adminRow!.displayName);
      }
    }
  });
});

describe('REPORT_REVIEWED copy end to end (claim 8)', () => {
  it('a DUPLICATE answered by a real merge: the merged copy, the merged listing title, and eventId the kept event', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const mergedTitle = (await eventRow(merged)).title;
    const reporter = await makeUser();
    const id = await fileReport(reporter, merged, 'DUPLICATE', keep);

    await mergeEvents(admin, { keepEventId: keep, mergeEventId: merged });
    expect(await report(id)).toMatchObject({
      eventId: keep,
      status: 'RESOLVED',
      resolution: 'EVENT_MERGED',
    });
    await mergeReviewDue(id);

    await scanReportReviews();

    const row = await only(reporter);
    expect(row).toMatchObject({
      title: `Thanks for your report on "${mergedTitle}"`,
      body: MERGED_DUPLICATE_BODY,
    });
    expect(row.data).toEqual({ reportId: id, eventId: keep });
  });

  // R13. Merge writes reviewed_at from the app clock (new Date()), not now(): the scan sees it once it is due.
  it('a SPAM report consolidated by a real merge gets the generic title, no note, and eventId the kept event', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const titles = [(await eventRow(keep)).title, (await eventRow(merged)).title];
    const reporter = await makeUser();
    const onKeep = await fileReport(reporter, keep, 'WRONG_VENUE');
    const spam = await fileReport(reporter, merged, 'SPAM');

    await mergeEvents(admin, { keepEventId: keep, mergeEventId: merged });
    expect(await report(spam)).toMatchObject({
      eventId: keep,
      status: 'RESOLVED',
      resolution: 'EVENT_MERGED',
      resolutionNote: CONSOLIDATED_NOTE,
    });
    expect((await report(onKeep)).status).toBe('OPEN');
    await mergeReviewDue(spam);

    await scanReportReviews();

    const row = await only(reporter);
    expect({ title: row.title, body: row.body }).toEqual({
      title: GENERIC_TITLE,
      body: MERGED_OTHER_BODY,
    });
    expect(row.data).toEqual({ reportId: spam, eventId: keep });
    const stored = JSON.stringify(row);
    for (const text of [CONSOLIDATED_NOTE, admin, ...titles]) {
      expect(stored).not.toContain(text);
    }
  });

  // R14. Kill-line: the EVENT_UNPUBLISHED clause of the generic-title test.
  it('an OTHER report on a listing unpublished through resolve-all gets the generic title, with the snapshot title nowhere', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const { title } = await eventRow(event);
    const details = tagged('details-the-listing-is-not-a-real-event');
    const [other, venue] = [await makeUser(), await makeUser()];
    const otherId = (await createReport(other, event, { reason: 'OTHER', details })).id;
    const venueId = await fileReport(venue, event, 'WRONG_VENUE');
    expect((await report(otherId)).eventSnapshot).toMatchObject({ title });

    await editEvent(admin, event, { status: 'DRAFT' });
    const done = await resolveReports(admin, {
      eventId: event,
      status: 'RESOLVED',
      resolution: 'EVENT_UNPUBLISHED',
      filedAtOrBefore: FAR_FUTURE,
    });
    expect(done.reportIds.sort()).toEqual([otherId, venueId].sort());

    await scanReportReviews();

    for (const [reporter, id] of [
      [other, otherId],
      [venue, venueId],
    ] as const) {
      const row = await only(reporter);
      expect({ title: row.title, body: row.body }).toEqual({
        title: GENERIC_TITLE,
        body: 'The listing was removed.',
      });
      expect(row.data).toEqual({ reportId: id, eventId: event });
      const stored = JSON.stringify(row);
      expect(stored).not.toContain(title);
      expect(stored).not.toContain(details);
    }
  });

  // R15 (OPEN sibling). Kill: the severe-sibling lookup skipped, or limited to closed reports.
  it('a DUPLICATE closed by a merge, on an event that also has a SCAM report, gets the generic title', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const titles = [(await eventRow(keep)).title, (await eventRow(merged)).title];
    const [dup, scam] = [await makeUser(), await makeUser()];
    const dupId = await fileReport(dup, merged, 'DUPLICATE', keep);
    const scamId = await fileReport(scam, merged, 'SCAM');

    await mergeEvents(admin, { keepEventId: keep, mergeEventId: merged });
    expect(await report(dupId)).toMatchObject({ eventId: keep, resolution: 'EVENT_MERGED' });
    // The SCAM report moved with the listing and is still OPEN: only the DUPLICATE was answered.
    expect(await report(scamId)).toMatchObject({ eventId: keep, status: 'OPEN' });
    await mergeReviewDue(dupId);

    await scanReportReviews();

    const row = await only(dup);
    expect({ title: row.title, body: row.body }).toEqual({
      title: GENERIC_TITLE,
      body: MERGED_DUPLICATE_BODY,
    });
    expect(row.data).toEqual({ reportId: dupId, eventId: keep });
    for (const text of titles) expect(JSON.stringify(row)).not.toContain(text);
    expect(await reviewedFor(scam)).toHaveLength(0);
  });

  // R16 A. Kill: the severe-sibling lookup not bounded by the window's events (table-wide).
  it('a DUPLICATE on one event keeps the named title when a SPAM report exists only on an unrelated event', async () => {
    const admin = await makeUser('ADMIN');
    const [eventA, eventB] = [await makeEvent(), await makeEvent()];
    const titleA = (await eventRow(eventA)).title;
    const [dup, spam] = [await makeUser(), await makeUser()];
    const dupId = await fileReport(dup, eventA, 'DUPLICATE');
    await fileReport(spam, eventB, 'SPAM');
    await reviewReport(dupId, admin, { status: 'DISMISSED' });

    await scanReportReviews();

    const row = await only(dup);
    expect({ title: row.title, body: row.body }).toEqual({
      title: `Thanks for your report on "${titleA}"`,
      body: DISMISSED_BODY,
    });
    expect(row.data).toEqual({ reportId: dupId, eventId: eventA });
  });

  // R16 B. Kill: the severe-sibling lookup skipped.
  it('a DUPLICATE on an event that has its own OPEN SPAM report gets the generic title', async () => {
    const admin = await makeUser('ADMIN');
    const eventA = await makeEvent();
    const titleA = (await eventRow(eventA)).title;
    const [dup, spam] = [await makeUser(), await makeUser()];
    const dupId = await fileReport(dup, eventA, 'DUPLICATE');
    await fileReport(spam, eventA, 'SPAM');
    await reviewReport(dupId, admin, { status: 'DISMISSED' });

    await scanReportReviews();

    const row = await only(dup);
    expect({ title: row.title, body: row.body }).toEqual({
      title: GENERIC_TITLE,
      body: DISMISSED_BODY,
    });
    expect(JSON.stringify(row)).not.toContain(titleA);
  });

  // R17 (observation, not a mutant target). Merge step 5 takes report rows FOR UPDATE. The scan's plain reads, in
  // its read-only repeatable-read transaction, take no row locks, so they never queue behind such a holder.
  it('completes while another session holds the window reports and their severe sibling FOR UPDATE', async () => {
    await scanReportReviews(); // anything already due elsewhere in this database
    const event = await makeEvent();
    const [a, b, scam] = [await makeUser(), await makeUser(), await makeUser()];
    const ids = [
      await closedReport({ reporterId: a, eventId: event, reviewedAt: sql`now()` }),
      await closedReport({
        reporterId: b,
        eventId: event,
        status: 'DISMISSED',
        reviewedAt: sql`now()`,
      }),
      await fileReport(scam, event, 'SCAM'),
    ];

    const holder = await openTx();
    try {
      const { rows: locked } = await holder.client.query(
        'SELECT id FROM event_reports WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
        [ids],
      );
      expect(locked).toHaveLength(3);
      const startedAt = performance.now();
      // A scan that queued on the row locks would never finish while the holder is open.
      const inserted = await within(scanReportReviews(), 5000, 'scan beside a FOR UPDATE holder');
      const elapsed = performance.now() - startedAt;
      expect(inserted).toBe(2);
      expect(elapsed).toBeLessThan(1000);
    } finally {
      await holder.abandon();
    }

    // The sibling lookup still saw the locked SCAM report.
    expect((await only(a)).title).toBe(GENERIC_TITLE);
    expect((await only(b)).title).toBe(GENERIC_TITLE);
  });

  // R18. Kill: the repeatable-read transaction around the window read and the sibling lookup. The driver is
  // intercepted so a real merge commits between the two reads; with one snapshot the lookup still sees the SCAM
  // report on the merged listing, without it the lookup finds nothing there and the listing's title leaks.
  it('a merge committing between the window read and the sibling lookup cannot leak the title of a SCAM-reported listing', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const mergedTitle = (await eventRow(merged)).title;
    const [venue, scam] = [await makeUser(), await makeUser()];
    const closedId = await fileReport(venue, merged, 'WRONG_VENUE');
    await reviewReport(closedId, admin, { status: 'DISMISSED' });
    const scamId = await fileReport(scam, merged, 'SCAM');

    let fired = false;
    const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (
      this: Client,
      ...args: unknown[]
    ) {
      const [first] = args as [string | { text?: string }];
      const text = typeof first === 'string' ? first : (first?.text ?? '');
      const forward = () => (originalQuery as (...a: unknown[]) => unknown).apply(this, args);
      if (!fired && text.includes('group by "event_reports"."event_id"')) {
        fired = true;
        return mergeEvents(admin, { keepEventId: keep, mergeEventId: merged }).then(forward);
      }
      return forward();
    } as typeof Client.prototype.query);
    try {
      await scanReportReviews();
    } finally {
      spy.mockRestore();
    }

    expect(fired).toBe(true);
    // The merge committed before the lookup ran: both reports had already left the merged listing.
    expect(await report(closedId)).toMatchObject({ eventId: keep });
    expect(await report(scamId)).toMatchObject({ eventId: keep, status: 'OPEN' });
    const row = await only(venue);
    expect({ title: row.title, body: row.body }).toEqual({
      title: GENERIC_TITLE,
      body: DISMISSED_BODY,
    });
    expect(JSON.stringify(row)).not.toContain(mergedTitle);
  });

  // R15, closed sibling. Kill: the severe-sibling lookup skipped, limited to OPEN reports, or table-wide (control).
  it('a WRONG_VENUE report on an event whose SCAM report was dismissed two days ago gets the generic title', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const { title } = await eventRow(event);
    const [scam, venue] = [await makeUser(), await makeUser()];
    const scamId = await closedReport({
      reporterId: scam,
      eventId: event,
      reason: 'SCAM',
      status: 'DISMISSED',
      reviewedAt: sql`now() - interval '2 days'`,
      snapshot: { title },
    });
    const venueId = await fileReport(venue, event, 'WRONG_VENUE');
    await reviewReport(venueId, admin, { status: 'RESOLVED', resolution: 'ALREADY_FIXED' });
    // Control: a report on another event is not affected by this event's SCAM report.
    const elsewhere = await makeEvent();
    const elsewhereTitle = (await eventRow(elsewhere)).title;
    const control = await makeUser();
    const controlId = await fileReport(control, elsewhere, 'WRONG_VENUE');
    await reviewReport(controlId, admin, { status: 'RESOLVED', resolution: 'ALREADY_FIXED' });

    await scanReportReviews();

    expect((await only(control)).title).toBe(`Thanks for your report on "${elsewhereTitle}"`);
    const row = await only(venue);
    expect({ title: row.title, body: row.body }).toEqual({
      title: GENERIC_TITLE,
      body: 'The listing had already been corrected.',
    });
    expect(JSON.stringify(row)).not.toContain(title);
    // The sibling itself is outside the window, so it is not notified again.
    expect((await report(scamId)).status).toBe('DISMISSED');
    expect(await reviewedFor(scam)).toHaveLength(0);
  });

  // The reporter's own SPAM/SCAM/INAPPROPRIATE reason. Removing `GENERIC_TITLE_REASONS.includes(row.reason) ||` is an
  // equivalent mutant: the severe-sibling lookup matches the report's own row, so it is already true here.
  it('SPAM, SCAM and INAPPROPRIATE get the generic title with no listing name, whatever the outcome', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const { title } = await eventRow(event);
    const [spam, scam, inappropriate] = [await makeUser(), await makeUser(), await makeUser()];
    const spamId = await fileReport(spam, event, 'SPAM');
    const scamId = await fileReport(scam, event, 'SCAM');
    const inappropriateId = await fileReport(inappropriate, event, 'INAPPROPRIATE');

    await reviewReport(spamId, admin, { status: 'DISMISSED' });
    await reviewReport(scamId, admin, { status: 'RESOLVED', resolution: 'ALREADY_FIXED' });
    await editEvent(admin, event, { status: 'DRAFT' });
    await reviewReport(inappropriateId, admin, {
      status: 'RESOLVED',
      resolution: 'EVENT_UNPUBLISHED',
    });

    await scanReportReviews();

    const expected: [string, string][] = [
      [spam, DISMISSED_BODY],
      [scam, 'The listing had already been corrected.'],
      [inappropriate, 'The listing was removed.'],
    ];
    for (const [reporter, body] of expected) {
      const row = await only(reporter);
      expect({ title: row.title, body: row.body }).toEqual({ title: GENERIC_TITLE, body });
      expect(JSON.stringify(row)).not.toContain(title);
    }
  });

  it('WRONG_DATE_TIME fixed by an admin edit names the listing as reported, not as renamed', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const reportedTitle = (await eventRow(event)).title;
    const reporter = await makeUser();
    const id = await fileReport(reporter, event, 'WRONG_DATE_TIME');
    const renamed = tagged('renamed');
    await editEvent(admin, event, { title: renamed });
    await reviewReport(id, admin, { status: 'RESOLVED', resolution: 'EVENT_UPDATED' });

    await scanReportReviews();

    const row = await only(reporter);
    expect({ title: row.title, body: row.body }).toEqual({
      title: `Thanks for your report on "${reportedTitle}"`,
      body: 'The listing was corrected.',
    });
    expect(JSON.stringify(row)).not.toContain(renamed);
  });

  it('EVENT_CANCELLED and DISMISSED copy for a titled report', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const { title } = await eventRow(event);
    const [cancelled, dismissed] = [await makeUser(), await makeUser()];
    const cancelledId = await fileReport(cancelled, event, 'WRONG_DATE_TIME');
    const dismissedId = await fileReport(dismissed, event, 'WRONG_VENUE');
    await reviewReport(dismissedId, admin, { status: 'DISMISSED' });
    await editEvent(admin, event, { status: 'CANCELLED' });
    await reviewReport(cancelledId, admin, { status: 'RESOLVED', resolution: 'EVENT_CANCELLED' });

    await scanReportReviews();

    const rowC = await only(cancelled);
    const rowD = await only(dismissed);
    expect({ title: rowC.title, body: rowC.body }).toEqual({
      title: `Thanks for your report on "${title}"`,
      body: 'The listing is now marked cancelled.',
    });
    expect({ title: rowD.title, body: rowD.body }).toEqual({
      title: `Thanks for your report on "${title}"`,
      body: DISMISSED_BODY,
    });
  });

  // Kill-lines: the blank-title checks, and `->> 'title'` (as `->`, node-pg hands back the same JS string, but a
  // non-string title comes back as a number and crashes the scan).
  it('a snapshot with no usable title gets the generic title, and a title with quotes, non-ASCII or a non-string passes through as text', async () => {
    const event = await makeEvent();
    const odd = 'Say "hi" — Ünïcødé 🎉';
    const cases: [Record<string, unknown>, string][] = [
      [{}, GENERIC_TITLE],
      [{ title: null }, GENERIC_TITLE],
      [{ title: '   ' }, GENERIC_TITLE],
      [{ title: odd }, `Thanks for your report on "${odd}"`],
      [{ title: 42 }, 'Thanks for your report on "42"'],
    ];
    const reporters: string[] = [];
    for (const [snapshot] of cases) {
      const reporterId = await makeUser();
      reporters.push(reporterId);
      await closedReport({ reporterId, eventId: event, reviewedAt: sql`now()`, snapshot });
    }

    await scanReportReviews();

    for (const [i, [, title]] of cases.entries()) {
      expect((await only(reporters[i]!)).title).toBe(title);
    }
  });
});

describe('REPORT_REVIEWED dedup (claim 7)', () => {
  it('the unique index behind ON CONFLICT is (user_id, dedup_key) and not partial', async () => {
    const { rows } = await pool.query<{ unique: boolean; full: boolean; cols: string[] }>(
      `SELECT i.indisunique AS unique, i.indpred IS NULL AS full,
              array(SELECT a.attname::text FROM unnest(i.indkey::int2[]) WITH ORDINALITY k(attnum, ord)
                    JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum ORDER BY k.ord) AS cols
         FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname = 'idx_notifications_user_dedup_key'`,
    );
    expect(rows).toEqual([{ unique: true, full: true, cols: ['user_id', 'dedup_key'] }]);
  });

  // Kill-lines: `.onConflictDoNothing({ target: [notifications.userId, notifications.dedupKey] })` and the key
  // builder `REPORT_REVIEWED:${p.reportId}` (made non-deterministic).
  it('a second scan inserts nothing', async () => {
    await scanReportReviews(); // anything already due elsewhere in this database
    const admin = await makeUser('ADMIN');
    const reporter = await makeUser();
    const id = await fileReport(reporter, await makeEvent(), 'WRONG_VENUE');
    await reviewReport(id, admin, { status: 'DISMISSED' });

    expect(await scanReportReviews()).toBe(1);
    expect(await scanReportReviews()).toBe(0);

    const rows = await reviewedFor(reporter);
    expect(rows.map((r) => r.dedupKey)).toEqual([`REPORT_REVIEWED:${id}`]);
  });

  // Kill-line: the key builder without the report id.
  it('one reporter with two closed reports gets one notification per report', async () => {
    const reporter = await makeUser();
    const [e1, e2] = [await makeEvent(), await makeEvent()];
    const r1 = await closedReport({ reporterId: reporter, eventId: e1, reviewedAt: sql`now()` });
    const r2 = await closedReport({
      reporterId: reporter,
      eventId: e2,
      status: 'DISMISSED',
      reviewedAt: sql`now() - interval '2 hours'`,
    });

    await scanReportReviews();

    const rows = await reviewedFor(reporter);
    expect(rows.map((r) => r.dedupKey).sort()).toEqual(
      [`REPORT_REVIEWED:${r1}`, `REPORT_REVIEWED:${r2}`].sort(),
    );
  });

  // Kill-line: the onConflictDoNothing. Both INSERTs are parked in flight at once: the first on its FK check
  // (KEY SHARE on the reporter's users row, held FOR UPDATE here), the second on the first's uncommitted entry
  // in the unique index. Releasing the holder lets them finish together.
  it('two scans started together insert one row between them', async () => {
    await scanReportReviews(); // anything already due elsewhere in this database
    const reporter = await makeUser();
    const id = await closedReport({
      reporterId: reporter,
      eventId: await makeEvent(),
      reviewedAt: sql`now()`,
    });

    const holder = await holdRowLock('users', reporter, 'UPDATE');
    try {
      const first = started(scanReportReviews());
      const second = started(scanReportReviews());
      await waitForBlocked(2);
      await holder.commit();
      const results = await within(
        Promise.all([settle(first), settle(second)]),
        10_000,
        'two scans',
      );
      expect(results.map(outcomeOf)).toEqual(['ok', 'ok']);
      const inserted = results.map((r) => (r.ok ? r.value : NaN));
      expect(inserted.reduce((sum, n) => sum + n, 0)).toBe(1);
    } finally {
      await holder.abandon();
    }

    const rows = await reviewedFor(reporter);
    expect(rows.map((r) => r.dedupKey)).toEqual([`REPORT_REVIEWED:${id}`]);
  });
});

describe('notification dispatch job', () => {
  // Kill-line: scanReportReviews() in handleNotificationDispatch's Promise.all.
  it('runs the report scan', async () => {
    const reporter = await makeUser();
    const id = await closedReport({
      reporterId: reporter,
      eventId: await makeEvent(),
      reviewedAt: sql`now()`,
    });

    await handleNotificationDispatch({
      jobType: 'NOTIFICATION_DISPATCH',
      scheduledAt: new Date().toISOString(),
    });

    expect((await only(reporter)).dedupKey).toBe(`REPORT_REVIEWED:${id}`);
  });
});

interface PlanNode {
  'Node Type': string;
  'Index Name'?: string;
  'Relation Name'?: string;
  'Index Cond'?: string;
  Plans?: PlanNode[];
}
const planNodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(planNodes)];

interface SentQuery {
  text: string;
  values: unknown[];
}

/**
 * Runs the real scan against another database and returns every statement it sent, with parameters. config reads
 * DATABASE_URL at import, so the client and triggers modules are imported afresh with it pointed at `url`; the
 * lane's own modules keep their pool. DATABASE_URL is restored (never deleted: dotenv would then load .env's).
 */
async function scanStatementsOn(url: string, dbName: string): Promise<SentQuery[]> {
  const laneUrl = process.env.DATABASE_URL!;
  process.env.DATABASE_URL = url;
  vi.resetModules();
  try {
    const other = await import('../../src/db/client');
    const triggers = await import('../../src/modules/notifications/notification-triggers');
    try {
      const { rows } = await other.pool.query<{ name: string }>(
        'SELECT current_database() AS name',
      );
      if (rows[0]?.name !== dbName)
        throw new Error('the re-imported pool is not on the scratch database');
      const sent: SentQuery[] = [];
      const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (
        this: Client,
        ...args: unknown[]
      ) {
        const [first, second] = args as [
          string | { text?: string; values?: unknown[] },
          unknown[] | undefined,
        ];
        const text = typeof first === 'string' ? first : (first?.text ?? '');
        const values = second ?? (typeof first === 'string' ? undefined : first?.values) ?? [];
        sent.push({ text, values });
        return (originalQuery as (...a: unknown[]) => unknown).apply(this, args);
      } as typeof Client.prototype.query);
      try {
        await triggers.scanReportReviews();
      } finally {
        spy.mockRestore();
      }
      return sent;
    } finally {
      await other.pool.end();
    }
  } finally {
    process.env.DATABASE_URL = laneUrl;
    vi.resetModules();
  }
}

/** `n` closed reports reviewed evenly over the last `days` days, spread over `eventCount` events; 40% severe. */
async function seedClosedReports(
  scratch: Pool,
  { n, days, eventCount }: { n: number; days: number; eventCount: number },
) {
  await scratch.query(
    `INSERT INTO users (email, display_name) SELECT 'r9-' || g || '@example.test', 'r9-' || g FROM generate_series(1, 50) g`,
  );
  await scratch.query(
    `INSERT INTO events (title, slug, starts_at)
     SELECT 'r9-' || g, 'r9-' || g, '2031-01-01T00:00:00Z' FROM generate_series(1, $1::int) g`,
    [eventCount],
  );
  await scratch.query(
    `WITH u AS (SELECT array_agg(id ORDER BY id) AS a FROM users), e AS (SELECT array_agg(id ORDER BY id) AS a FROM events)
     INSERT INTO event_reports (event_id, reporter_id, reason, event_snapshot, status, resolution, reviewed_at, created_at)
     SELECT e.a[1 + g % $2::int], u.a[1 + g % 50],
            (ARRAY['WRONG_DATE_TIME', 'WRONG_VENUE', 'DUPLICATE', 'SPAM', 'SCAM']::report_reason[])[1 + g % 5],
            '{"title": "r9"}'::jsonb,
            (CASE WHEN g % 3 = 0 THEN 'DISMISSED' ELSE 'RESOLVED' END)::report_status,
            (CASE WHEN g % 3 = 0 THEN NULL ELSE 'ALREADY_FIXED' END)::report_resolution,
            now() - g * ($3::int * interval '1 day') / $1::int,
            now() - g * ($3::int * interval '1 day') / $1::int - interval '1 hour'
       FROM generate_series(1, $1::int) g, u, e`,
    [n, eventCount, days],
  );
  await scratch.query('VACUUM ANALYZE event_reports');
}

const isIndexRead = (n: PlanNode) =>
  /^(Index Scan|Index Only Scan|Bitmap Index Scan)$/.test(n['Node Type']);

describe('scan query plans (R9)', () => {
  it('the window query reads idx_event_reports_reviewed, and the severe-sibling lookup is bounded by idx_event_reports_event, over 5k reports closed across 30 days', async () => {
    const { rows: lane } = await pool.query<{ name: string }>('SELECT current_database() AS name');
    const name = `${lane[0]!.name}_r9plan_${randomUUID().slice(0, 8)}`;
    await pool.query(`CREATE DATABASE "${name}"`);
    const url = new URL(process.env.DATABASE_URL!);
    url.pathname = `/${name}`;
    const scratch = new Pool({ connectionString: url.toString(), max: 1 });
    try {
      await migrate(drizzle(scratch), { migrationsFolder: MIGRATIONS });
      await seedClosedReports(scratch, { n: 5000, days: 30, eventCount: 2000 });

      const sent = (await scanStatementsOn(url.toString(), name)).filter((q) =>
        q.text.includes('from "event_reports"'),
      );
      const windowQuery = sent.filter((q) => q.text.includes('"reviewed_at" >= now()'));
      const siblingQuery = sent.filter((q) => q.text.includes('group by'));
      expect([windowQuery.length, siblingQuery.length, sent.length]).toEqual([1, 1, 2]);
      // The severe-sibling query is bounded by the window's events, not the whole table.
      expect(siblingQuery[0]!.values.length).toBeGreaterThan(100);
      expect(siblingQuery[0]!.values.length).toBeLessThan(400);

      const client = await scratch.connect();
      try {
        const plan = async (q: SentQuery) =>
          planNodes(
            (
              await client.query<{ 'QUERY PLAN': [{ Plan: PlanNode }] }>(
                `EXPLAIN (FORMAT JSON) ${q.text}`,
                q.values,
              )
            ).rows[0]!['QUERY PLAN'][0].Plan,
          );
        // Same snapshot mode the scan reads in.
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        // (a) as planned: the reviewed_at index, no sequential scan.
        const windowNodes = await plan(windowQuery[0]!);
        expect(
          windowNodes
            .filter((n) => n['Index Name'] === 'idx_event_reports_reviewed' && isIndexRead(n))
            .map((n) => n['Index Cond']?.includes('reviewed_at')),
        ).toEqual([true]);
        expect(windowNodes.filter((n) => n['Node Type'].includes('Seq Scan'))).toEqual([]);
        // (b) at this size the planner rightly reads the ~90-page table sequentially (at 300k it uses the index);
        // with seq scans priced out it must still be answerable from idx_event_reports_event, bounded by event_id.
        await client.query('SET LOCAL enable_seqscan = off');
        const siblingNodes = await plan(siblingQuery[0]!);
        expect(
          siblingNodes
            .filter((n) => n['Index Name'] === 'idx_event_reports_event' && isIndexRead(n))
            .map((n) => n['Index Cond']?.includes('event_id')),
        ).toEqual([true]);
        expect(siblingNodes.filter((n) => n['Node Type'].includes('Seq Scan'))).toEqual([]);
      } finally {
        await client.query('ROLLBACK').catch(() => undefined);
        client.release();
      }
    } finally {
      await scratch.end();
      await pool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    }
  });
});

// --- Migration 0015 -------------------------------------------------------------------------------------------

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
const ENTRY_0014 = journalEntry('0014_event_reports');
const ENTRY_0015 = journalEntry('0015_report_reviewed_notification');
/** drizzle's migrator records sha256 of the whole .sql file. */
const hashOf = (tag: string) =>
  createHash('sha256')
    .update(fs.readFileSync(path.join(MIGRATIONS, `${tag}.sql`)).toString())
    .digest('hex');

/** A migrations folder holding the journal up to and including `last` (by idx), so later files can't join in. */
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

const migrationRows = async (scratch: Pool) =>
  (
    await scratch.query<{ n: number; xacts: number }>(
      'SELECT count(*)::int AS n, count(DISTINCT xmin::text)::int AS xacts FROM drizzle.__drizzle_migrations',
    )
  ).rows[0];

const reportUpdatesColumn = async (target: Pool) =>
  (
    await target.query(
      `SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'notification_preferences' AND column_name = 'report_updates'`,
    )
  ).rows;

// Kill: a statement appended to 0015 that uses 'REPORT_REVIEWED' fails both tests with "unsafe use of new value".
describe('migration 0015 (claim 6)', () => {
  it('applies in one batch with every earlier migration on an empty database, and the lane runs this file', async () => {
    await withScratchDatabase('m15batch', async (scratch) => {
      await migrate(drizzle(scratch), { migrationsFolder: MIGRATIONS });
      // One inserting transaction for every row: the migrator ran the whole batch in one transaction.
      expect(await migrationRows(scratch)).toEqual({ n: journal.entries.length, xacts: 1 });
      const { rows } = await scratch.query<{ hash: string }>(
        'SELECT hash FROM drizzle.__drizzle_migrations WHERE created_at = $1',
        [ENTRY_0015.when],
      );
      expect(rows.map((r) => r.hash)).toEqual([hashOf(ENTRY_0015.tag)]);

      // Committed now, so the new value is usable.
      const {
        rows: [user],
      } = await scratch.query<{ id: string }>(
        "INSERT INTO users (email, display_name) VALUES ('m15@example.test', 'm15') RETURNING id",
      );
      const { rows: inserted } = await scratch.query<{ type: string }>(
        `INSERT INTO notifications (user_id, type, dedup_key, title)
         VALUES ($1, 'REPORT_REVIEWED', 'REPORT_REVIEWED:x', 't') RETURNING type`,
        [user!.id],
      );
      expect(inserted).toEqual([{ type: 'REPORT_REVIEWED' }]);
      expect(await reportUpdatesColumn(scratch)).toEqual([
        { data_type: 'boolean', is_nullable: 'NO', column_default: 'true' },
      ]);
    });

    // The lane's own database was migrated from this exact 0015 file.
    const { rows } = await pool.query<{ hash: string }>(
      'SELECT hash FROM drizzle.__drizzle_migrations WHERE created_at = $1',
      [ENTRY_0015.when],
    );
    expect(rows.map((r) => r.hash)).toEqual([hashOf(ENTRY_0015.tag)]);
    expect(await reportUpdatesColumn(pool)).toEqual([
      { data_type: 'boolean', is_nullable: 'NO', column_default: 'true' },
    ]);
  });

  // R10: on a populated 0014 database the column add is metadata-only (no table rewrite) and old rows read true.
  it('applies alone, in its own transaction, on a populated database at 0014: no rewrite, and existing rows read report_updates true', async () => {
    await withScratchDatabase('m15alone', async (scratch) => {
      await withFolderUpTo(ENTRY_0014, (folder) =>
        migrate(drizzle(scratch), { migrationsFolder: folder }),
      );
      expect(await migrationRows(scratch)).toEqual({ n: ENTRY_0014.idx + 1, xacts: 1 });

      const {
        rows: [user],
      } = await scratch.query<{ id: string }>(
        "INSERT INTO users (email, display_name) VALUES ('m15@example.test', 'm15') RETURNING id",
      );
      await scratch.query(
        'INSERT INTO notification_preferences (user_id, event_tomorrow, submission_updates) VALUES ($1, false, false)',
        [user!.id],
      );
      // Populated: a few thousand more users with preferences rows.
      await scratch.query(
        `WITH u AS (
           INSERT INTO users (email, display_name)
           SELECT 'm15-' || g || '@example.test', 'm15-' || g FROM generate_series(1, 5000) g RETURNING id)
         INSERT INTO notification_preferences (user_id, artist_new_event) SELECT id, false FROM u`,
      );
      const fileNode = async () =>
        (
          await scratch.query<{ node: string }>(
            "SELECT relfilenode::text AS node FROM pg_class WHERE oid = 'notification_preferences'::regclass",
          )
        ).rows[0]!.node;
      const nodeBefore = await fileNode();

      await withFolderUpTo(ENTRY_0015, (folder) =>
        migrate(drizzle(scratch), { migrationsFolder: folder }),
      );
      expect(await migrationRows(scratch)).toEqual({ n: ENTRY_0015.idx + 1, xacts: 2 });
      const {
        rows: [alone],
      } = await scratch.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations ' +
          'WHERE xmin = (SELECT xmin FROM drizzle.__drizzle_migrations WHERE created_at = $1)',
        [ENTRY_0015.when],
      );
      expect(alone?.n).toBe(1);

      const { rows: prefs } = await scratch.query(
        'SELECT event_tomorrow, submission_updates, report_updates FROM notification_preferences WHERE user_id = $1',
        [user!.id],
      );
      expect(prefs).toEqual([
        { event_tomorrow: false, submission_updates: false, report_updates: true },
      ]);
      expect(await fileNode()).toBe(nodeBefore);
      const {
        rows: [counts],
      } = await scratch.query<{ total: number; on: number }>(
        'SELECT count(*)::int AS total, count(*) FILTER (WHERE report_updates)::int AS on FROM notification_preferences',
      );
      expect(counts).toEqual({ total: 5001, on: 5001 });
      await scratch.query(
        `INSERT INTO notifications (user_id, type, dedup_key, title) VALUES ($1, 'REPORT_REVIEWED', 'k', 't')`,
        [user!.id],
      );
    });
  });
});
