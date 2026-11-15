import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { Client } from 'pg';
import supertest from 'supertest';
import { createApp } from '../../src/app';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { eventSources } from '../../src/db/schema/event-sources';
import { events } from '../../src/db/schema/events';
import { eventReports } from '../../src/db/schema/reports';
import { communitySubmissions } from '../../src/db/schema/submissions';
import { users } from '../../src/db/schema/users';
import { venues } from '../../src/db/schema/venues';
import { updateAdminEvent } from '../../src/modules/admin/admin-event.service';
import { mergeEvents } from '../../src/modules/admin/event-merge.service';
import { resolveReports, reviewReport } from '../../src/modules/admin/report-review.service';
import { signAccessToken } from '../../src/modules/auth/auth.service';
import { createReport } from '../../src/modules/reports/report.service';
import { encodeCursor } from '../../src/utils/pagination';
import { ConflictError, ForbiddenError } from '../../src/utils/errors';
import {
  cleanupReportRows,
  makeEvent,
  makeUser,
  outcomeOf,
  seedReport,
  settle,
  tagged,
} from './reports-harness';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). The reports admin API (P15) end to end:
// the grouped queue query and both keyset cursors at microsecond precision, the submitter join, the audit
// lookup behind checkResolution against rows the real admin services write, the state CHECK, the in-transaction
// actor check, and the two-call unpublish/cancel flow. Lock behaviour is in report-review-locks.test.ts. Each
// test that names a kill-line had that line mutated in a scratch worktree and was watched failing.

const app = createApp();
// Kept before any spy replaces it (T-C counts the statements a request sends).
const originalQuery = Client.prototype.query;

function bearer(userId: string): string {
  return `Bearer ${signAccessToken({ sub: userId, email: `${userId}@example.test`, role: 'ADMIN' })}`;
}

const http = (adminId: string) => ({
  get: (path: string) => supertest(app).get(`/api/v1${path}`).set('Authorization', bearer(adminId)),
  patch: (path: string, body: object) =>
    supertest(app).patch(`/api/v1${path}`).set('Authorization', bearer(adminId)).send(body),
  post: (path: string, body: object) =>
    supertest(app).post(`/api/v1${path}`).set('Authorization', bearer(adminId)).send(body),
});

type Reason = (typeof eventReports.$inferInsert)['reason'];

/** A filedAtOrBefore bound past every seeded report, for service calls that mean "all OPEN". */
const FAR_FUTURE = '9999-12-31T23:59:59.999999Z';

/** What the admin's screen shows as the newest OPEN report's createdAt (millisecond ISO), copied as is. */
async function newestShown(adminId: string, eventId: string): Promise<string> {
  const res = await http(adminId).get(`/admin/reports?eventId=${eventId}&status=OPEN&limit=1`);
  if (res.status !== 200 || res.body.data.length === 0) throw new Error('no open report shown');
  return res.body.data[0].createdAt as string;
}

/** A committed report with an exact created_at (ISO text, microseconds kept). */
async function reportAt(opts: {
  eventId: string;
  reporterId: string;
  createdAt: string;
  reason?: Reason;
  status?: 'OPEN' | 'RESOLVED' | 'DISMISSED';
}): Promise<string> {
  const status = opts.status ?? 'OPEN';
  const [row] = await db
    .insert(eventReports)
    .values({
      eventId: opts.eventId,
      reporterId: opts.reporterId,
      reason: opts.reason ?? 'WRONG_VENUE',
      eventSnapshot: { title: 'seeded' },
      status,
      resolution: status === 'RESOLVED' ? 'ALREADY_FIXED' : null,
      reviewedAt: status === 'OPEN' ? null : new Date('2031-01-01T00:00:00Z'),
      createdAt: sql`${opts.createdAt}::timestamptz`,
    })
    .returning({ id: eventReports.id });
  if (!row) throw new Error('report insert returned no row');
  return row.id;
}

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

async function eventUpdatedAt(id: string): Promise<Date> {
  const [row] = await db
    .select({ updatedAt: events.updatedAt })
    .from(events)
    .where(eq(events.id, id));
  if (!row) throw new Error(`event ${id} vanished`);
  return row.updatedAt;
}

/** An admin edit through the real service, so the update_event audit row is the one production writes. */
async function editEvent(adminId: string, eventId: string): Promise<void> {
  await updateAdminEvent(adminId, eventId, {
    expectedUpdatedAt: await eventUpdatedAt(eventId),
    title: tagged('edited'),
  });
}

interface QueueItem {
  event: {
    id: string;
    title: string;
    slug: string;
    status: string;
    startsAt: string;
    primarySource: string;
    venue: { id: string; name: string; city: string } | null;
  };
  openCount: number;
  distinctReporters: number;
  reasonCounts: Record<string, number>;
  severe: boolean;
  oldestOpenAt: string;
  latestOpenAt: string;
  submitters: { id: string; displayName: string; role: string }[];
}

/**
 * Every page of a cursor endpoint, in order. Stops at the first page that repeats an item it already returned
 * (a cursor that doesn't advance would otherwise loop until the rate limiter answers), so the caller's
 * expectation shows the duplicate.
 */
async function allPages<T>(
  adminId: string,
  path: string,
  limit: number,
  key: (item: T) => string = (item) => (item as { id: string }).id,
): Promise<T[]> {
  const items: T[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 200; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await http(adminId).get(
      `${path}${sep}limit=${limit}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    if (res.status !== 200) throw new Error(`${path}: ${res.status} ${JSON.stringify(res.body)}`);
    const data = res.body.data as T[];
    items.push(...data);
    if (data.some((item) => seen.has(key(item)))) return items;
    for (const item of data) seen.add(key(item));
    cursor = res.body.cursor as string | null;
    if (!cursor) return items;
  }
  throw new Error(`${path}: cursor never ended`);
}

/** The queue as one admin sees it, narrowed to the events a test made (the queue is database-wide). */
async function queueOf(adminId: string, mine: string[], query = '', limit = 100) {
  const items = await allPages<QueueItem>(
    adminId,
    `/admin/reports/queue${query}`,
    limit,
    (item) => item.event.id,
  );
  return items.filter((item) => mine.includes(item.event.id));
}

async function makeVenue(): Promise<{ id: string; name: string; city: string }> {
  const name = tagged('venue');
  const [row] = await db
    .insert(venues)
    .values({ name, slug: name, city: 'Testville' })
    .returning({ id: venues.id, name: venues.name, city: venues.city });
  if (!row) throw new Error('venue insert returned no row');
  return row;
}

/** A community submission, linked to `eventId` the way submission-conversion.ts links it. */
async function communitySource(
  eventId: string,
  submitterId: string,
  createdAt: string,
): Promise<string> {
  const [sub] = await db
    .insert(communitySubmissions)
    .values({
      submitterId,
      eventTitle: tagged('submission'),
      eventStartsAt: new Date('2031-03-01T02:00:00Z'),
      status: 'APPROVED',
      createdAt: sql`${createdAt}::timestamptz`,
    })
    .returning({ id: communitySubmissions.id });
  if (!sub) throw new Error('submission insert returned no row');
  await db.insert(eventSources).values({ eventId, sourceType: 'COMMUNITY', externalId: sub.id });
  return sub.id;
}

afterEach(async () => {
  await cleanupReportRows();
});

afterAll(async () => {
  await pool.end();
});

describe('GET /admin/reports/queue (claim 6)', () => {
  // Kills: the queue's `.orderBy(asc(oldest), asc(eventReports.eventId))` (tie-break dropped: the five tied
  // events come back in hash order and the paged walk skips some), and `isoMicros`' to_char (a JS-Date
  // millisecond cursor: every event in that millisecond is still "after" it, so the walk repeats them).
  it('oldest OPEN report first, event id breaking ties; paging is exact through microsecond ties', async () => {
    const admin = await makeUser('ADMIN');
    const made: string[] = [];
    for (let i = 0; i < 8; i++) made.push(await makeEvent());
    const byId = [...made].sort();
    const at = (micros: number) => `2001-02-03T04:05:06.789${String(micros).padStart(3, '0')}Z`;
    // Three events alone on their microsecond, highest id earliest, so time order is not id order; five
    // tied on one microsecond, all inside the same millisecond.
    const [s0, s1, s2] = [byId[7]!, byId[6]!, byId[5]!];
    const tied = byId.slice(0, 5);
    const expected = [s0, s1, ...tied, s2];
    await reportAt({ eventId: s0, reporterId: await makeUser(), createdAt: at(10) });
    await reportAt({ eventId: s1, reporterId: await makeUser(), createdAt: at(20) });
    for (const id of tied) {
      await reportAt({ eventId: id, reporterId: await makeUser(), createdAt: at(30) });
    }
    await reportAt({ eventId: s2, reporterId: await makeUser(), createdAt: at(40) });
    // Closed reports never count: s2's DISMISSED one is older than everything here.
    await reportAt({
      eventId: s2,
      reporterId: await makeUser(),
      createdAt: '2000-01-01T00:00:00.000001Z',
      status: 'DISMISSED',
    });
    // A later OPEN report moves latestOpenAt only.
    await reportAt({ eventId: tied[2]!, reporterId: await makeUser(), createdAt: at(999) });

    const whole = await queueOf(admin, made, '', 100);
    expect(whole.map((item) => item.event.id)).toEqual(expected);
    for (const limit of [1, 2, 3]) {
      const walked = await queueOf(admin, made, '', limit);
      expect({ limit, ids: walked.map((item) => item.event.id) }).toEqual({ limit, ids: expected });
    }

    const byEvent = new Map(whole.map((item) => [item.event.id, item]));
    expect(byEvent.get(s2)).toMatchObject({
      openCount: 1,
      oldestOpenAt: '2001-02-03T04:05:06.789Z',
      latestOpenAt: '2001-02-03T04:05:06.789Z',
    });
    expect(byEvent.get(tied[2]!)).toMatchObject({
      openCount: 2,
      distinctReporters: 2,
      reasonCounts: { WRONG_VENUE: 2 },
      oldestOpenAt: '2001-02-03T04:05:06.789Z',
      latestOpenAt: '2001-02-03T04:05:06.789Z',
    });
  });

  it('the reason and severe filters choose events; counts still describe every OPEN report of each', async () => {
    const admin = await makeUser('ADMIN');
    const venue = await makeVenue();
    const [scam, plain, rude, closedOnly] = [
      await makeEvent(),
      await makeEvent(),
      await makeEvent(),
      await makeEvent(),
    ];
    await db.update(events).set({ venueId: venue.id }).where(eq(events.id, scam));
    const t = (n: number) => `2001-05-06T07:08:09.00000${n}Z`;
    await reportAt({
      eventId: scam,
      reporterId: await makeUser(),
      reason: 'SCAM',
      createdAt: t(1),
    });
    await reportAt({
      eventId: scam,
      reporterId: await makeUser(),
      reason: 'WRONG_DATE_TIME',
      createdAt: t(2),
    });
    await reportAt({
      eventId: scam,
      reporterId: await makeUser(),
      reason: 'WRONG_DATE_TIME',
      createdAt: t(3),
    });
    await reportAt({
      eventId: scam,
      reporterId: await makeUser(),
      reason: 'SPAM',
      createdAt: t(4),
      status: 'DISMISSED',
    });
    await reportAt({ eventId: plain, reporterId: await makeUser(), createdAt: t(5) });
    await reportAt({
      eventId: plain,
      reporterId: await makeUser(),
      reason: 'SCAM',
      createdAt: t(6),
      status: 'DISMISSED',
    });
    await reportAt({
      eventId: rude,
      reporterId: await makeUser(),
      reason: 'INAPPROPRIATE',
      createdAt: t(7),
    });
    await reportAt({
      eventId: closedOnly,
      reporterId: await makeUser(),
      reason: 'SPAM',
      createdAt: t(8),
      status: 'RESOLVED',
    });
    const mine = [scam, plain, rude, closedOnly];
    const ids = async (query: string) =>
      (await queueOf(admin, mine, query)).map((item) => item.event.id);

    expect(await ids('')).toEqual([scam, plain, rude]);
    expect(await ids('?reason=SCAM')).toEqual([scam]);
    expect(await ids('?reason=SPAM')).toEqual([]);
    expect(await ids('?severe=true')).toEqual([scam, rude]);
    expect(await ids('?severe=false')).toEqual([plain]);
    expect(await ids('?reason=WRONG_VENUE&severe=false')).toEqual([plain]);
    expect(await ids('?reason=WRONG_DATE_TIME&severe=false')).toEqual([]);

    const [item] = await queueOf(admin, [scam], '?reason=SCAM');
    const [eventRow] = await db.select().from(events).where(eq(events.id, scam));
    expect(item).toEqual({
      event: {
        id: scam,
        title: eventRow!.title,
        slug: eventRow!.slug,
        status: 'PUBLISHED',
        startsAt: '2031-03-01T02:00:00.000Z',
        primarySource: 'TICKETMASTER',
        venue,
      },
      openCount: 3,
      distinctReporters: 3,
      reasonCounts: { SCAM: 1, WRONG_DATE_TIME: 2 },
      severe: true,
      oldestOpenAt: '2001-05-06T07:08:09.000Z',
      latestOpenAt: '2001-05-06T07:08:09.000Z',
      submitters: [],
    });
    const [plainItem] = await queueOf(admin, [plain]);
    expect(plainItem).toMatchObject({
      severe: false,
      reasonCounts: { WRONG_VENUE: 1 },
      event: { venue: null },
    });
  });
});

describe('queue submitters (claim 8)', () => {
  // Kill: the join in submittersByEvent, `communitySubmissions.id = case ... eventSources.externalId::uuid end`,
  // replaced by the plausible `communitySubmissions.mergedEventId = eventSources.eventId`.
  it('submitters come from COMMUNITY sources whose external id is the submission id, deduped, in submission order', async () => {
    const admin = await makeUser('ADMIN');
    const [event, other] = [await makeEvent(), await makeEvent()];
    await db.update(events).set({ primarySource: 'COMMUNITY' }).where(eq(events.id, event));
    const [first, second, outsider, merger] = [
      await makeUser('PROMOTER'),
      await makeUser(),
      await makeUser(),
      await makeUser(),
    ];
    await communitySource(event, first, '2030-01-01T00:00:00.000001Z');
    await communitySource(event, second, '2030-01-01T00:00:00.000002Z');
    await communitySource(event, first, '2030-01-01T00:00:00.000003Z'); // the same submitter again
    // A Ticketmaster source whose external id happens to be a submission id is not a community source.
    const [decoy] = await db
      .insert(communitySubmissions)
      .values({
        submitterId: outsider,
        eventTitle: tagged('submission'),
        eventStartsAt: new Date('2031-03-01T02:00:00Z'),
      })
      .returning({ id: communitySubmissions.id });
    await db
      .insert(eventSources)
      .values({ eventId: event, sourceType: 'TICKETMASTER', externalId: decoy!.id });
    // A submission merged into the event but not one of its sources is not a submitter of it.
    await db.insert(communitySubmissions).values({
      submitterId: merger,
      eventTitle: tagged('submission'),
      eventStartsAt: new Date('2031-03-01T02:00:00Z'),
      status: 'MERGED',
      mergedEventId: event,
    });
    // A COMMUNITY source with an external id that is not a uuid: the text comparison never casts it.
    await db
      .insert(eventSources)
      .values({ eventId: other, sourceType: 'COMMUNITY', externalId: tagged('not-a-uuid') });
    await reportAt({
      eventId: event,
      reporterId: await makeUser(),
      createdAt: '2001-07-01T00:00:00.000001Z',
    });
    await reportAt({
      eventId: other,
      reporterId: await makeUser(),
      createdAt: '2001-07-01T00:00:00.000002Z',
    });

    const items = await queueOf(admin, [event, other]);
    const names = new Map(
      (
        await db
          .select({ id: users.id, displayName: users.displayName })
          .from(users)
          .where(inArray(users.id, [first, second]))
      ).map((row) => [row.id, row.displayName]),
    );
    expect(items.map((item) => [item.event.id, item.event.primarySource])).toEqual([
      [event, 'COMMUNITY'],
      [other, 'TICKETMASTER'],
    ]);
    expect(items[0]!.submitters).toEqual([
      { id: first, displayName: names.get(first), role: 'PROMOTER' },
      { id: second, displayName: names.get(second), role: 'USER' },
    ]);
    expect(items[1]!.submitters).toEqual([]);
  });
});

describe('GET /admin/reports (claim 7)', () => {
  // Kill: listAdminReports' cursor `encodeCursor({ createdAt: lastAt, ... })` given `last.createdAt.toISOString()`
  // instead: a millisecond cursor sits below every row of that millisecond, so the walk skips them.
  it('createdAt desc, id desc; the cursor is exact for rows in the same millisecond and for ties', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const at = (micros: number) => `2002-03-04T05:06:07.123${String(micros).padStart(3, '0')}Z`;
    const rows: { id: string; micros: number }[] = [];
    for (const micros of [100, 200, 300, 400, 500, 600, 350, 350, 350]) {
      rows.push({
        id: await reportAt({ eventId: event, reporterId: await makeUser(), createdAt: at(micros) }),
        micros,
      });
    }
    const expected = [...rows]
      .sort((a, b) => b.micros - a.micros || (a.id < b.id ? 1 : -1))
      .map((row) => row.id);

    for (const limit of [1, 2, 4, 100]) {
      const listed = await allPages<{ id: string; createdAt: string }>(
        admin,
        `/admin/reports?eventId=${event}`,
        limit,
      );
      expect({ limit, ids: listed.map((row) => row.id) }).toEqual({ limit, ids: expected });
      expect(listed.every((row) => row.createdAt === '2002-03-04T05:06:07.123Z')).toBe(true);
    }
  });

  it('filters by reporter, status and reason', async () => {
    const admin = await makeUser('ADMIN');
    const [event, other] = [await makeEvent(), await makeEvent()];
    const reporter = await makeUser();
    const open = await seedReport({ eventId: event, reporterId: reporter, reason: 'SPAM' });
    const closed = await seedReport({ eventId: other, reporterId: reporter, status: 'DISMISSED' });
    await seedReport({ eventId: event, reporterId: await makeUser(), reason: 'SPAM' });

    const ids = async (query: string) =>
      (await allPages<{ id: string }>(admin, `/admin/reports?${query}`, 100)).map((row) => row.id);
    expect((await ids(`reporterId=${reporter}`)).sort()).toEqual([open, closed].sort());
    expect(await ids(`reporterId=${reporter}&status=DISMISSED`)).toEqual([closed]);
    expect(await ids(`reporterId=${reporter}&reason=SPAM`)).toEqual([open]);
    expect(await ids(`eventId=${event}&reporterId=${reporter}`)).toEqual([open]);
  });
});

describe('AdminReportView (claim 9)', () => {
  // Kill: `updatedAt: row.liveUpdatedAt` in selectReportViews replaced by the snapshot's updatedAt (STALE).
  it('event.updatedAt is the live token: PATCH /admin/events/:id accepts it after a later edit; reporter stats count by status', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const reporter = await makeUser();
    const filed = await createReport(reporter, event, { reason: 'WRONG_VENUE' });
    await editEvent(admin, event); // the snapshot's updatedAt is stale from here on
    for (const status of ['RESOLVED', 'RESOLVED', 'DISMISSED'] as const) {
      await seedReport({ eventId: await makeEvent(), reporterId: reporter, status });
    }
    await seedReport({ eventId: event, reporterId: await makeUser(), status: 'RESOLVED' });

    const res = await http(admin).get(`/admin/reports?eventId=${event}&reporterId=${reporter}`);
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveLength(1);
    const view = res.body.data[0];
    const [reporterRow] = await db.select().from(users).where(eq(users.id, reporter));
    const [eventRow] = await db.select().from(events).where(eq(events.id, event));
    expect(view).toMatchObject({
      id: filed.id,
      status: 'OPEN',
      resolution: null,
      reviewedAt: null,
      reviewedBy: null,
      resolutionNote: null,
      reporter: {
        id: reporter,
        displayName: reporterRow!.displayName,
        role: 'USER',
        stats: { open: 1, resolved: 2, dismissed: 1 },
      },
      event: {
        id: event,
        title: eventRow!.title,
        slug: eventRow!.slug,
        status: 'PUBLISHED',
        updatedAt: eventRow!.updatedAt.toISOString(),
      },
    });
    expect(view.eventSnapshot.updatedAt).not.toBe(view.event.updatedAt);

    const stale = await http(admin).patch(`/admin/events/${event}`, {
      expectedUpdatedAt: view.eventSnapshot.updatedAt,
      title: tagged('stale'),
    });
    expect({ status: stale.status, reason: stale.body.error?.details?.reason }).toEqual({
      status: 409,
      reason: 'STALE',
    });
    const fresh = await http(admin).patch(`/admin/events/${event}`, {
      expectedUpdatedAt: view.event.updatedAt,
      title: tagged('fresh'),
    });
    expect(fresh.status).toBe(200);
  });
});

describe('reviews write rows chk_event_reports_state accepts (claim 10)', () => {
  // Kill: `const resolution = decision.status === 'RESOLVED' ? ... : null` set for DISMISSED too -> 23514, a 500.
  it('DISMISSED (resolution null), RESOLVED (resolution set) and bulk DISMISSED all commit, each audited once', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const [a, b, c, d] = [
      await seedReport({ eventId: event, reporterId: await makeUser(), reason: 'SPAM' }),
      await seedReport({ eventId: event, reporterId: await makeUser() }),
      await seedReport({ eventId: event, reporterId: await makeUser() }),
      await seedReport({ eventId: event, reporterId: await makeUser() }),
    ];

    const dismissed = await http(admin).patch(`/admin/reports/${a}`, {
      status: 'DISMISSED',
      note: '  not a scam  ',
    });
    expect(dismissed.status).toBe(200);
    const [adminRow] = await db.select().from(users).where(eq(users.id, admin));
    expect(dismissed.body.data).toMatchObject({
      id: a,
      status: 'DISMISSED',
      resolution: null,
      resolutionNote: 'not a scam',
      reviewedBy: { id: admin, displayName: adminRow!.displayName },
    });
    const resolved = await http(admin).patch(`/admin/reports/${b}`, {
      status: 'RESOLVED',
      resolution: 'ALREADY_FIXED',
      note: '   ',
    });
    expect(resolved.status).toBe(200);
    const bulk = await http(admin).post('/admin/reports/resolve', {
      eventId: event,
      status: 'DISMISSED',
      filedAtOrBefore: await newestShown(admin, event),
    });
    expect(bulk.status).toBe(200);
    expect(bulk.body.data.resolvedCount).toBe(2);
    expect([...bulk.body.data.reportIds].sort()).toEqual([c, d].sort());

    expect(await report(a)).toMatchObject({
      status: 'DISMISSED',
      resolution: null,
      resolutionNote: 'not a scam',
      reviewedBy: admin,
    });
    expect(await report(b)).toMatchObject({
      status: 'RESOLVED',
      resolution: 'ALREADY_FIXED',
      resolutionNote: null,
    });
    for (const id of [a, b, c, d]) expect((await report(id)).reviewedAt).toBeInstanceOf(Date);
    const audit = await reviewAudit(admin);
    expect(audit.map((row) => [row.targetId, row.action]).sort()).toEqual(
      [
        [a, 'report_dismissed'],
        [b, 'report_resolved'],
        [c, 'report_dismissed'],
        [d, 'report_dismissed'],
      ].sort(),
    );
    expect(audit.find((row) => row.targetId === a)?.details).toEqual({
      eventId: event,
      reason: 'SPAM',
      resolution: null,
      note: 'not a scam',
    });

    const again = await http(admin).patch(`/admin/reports/${a}`, { status: 'DISMISSED' });
    expect({ status: again.status, message: again.body.error?.message }).toEqual({
      status: 409,
      message: 'Report has already been reviewed',
    });
  });
});

describe('checkResolution against real audit rows (claim 5)', () => {
  const resolve = (
    adminId: string,
    reportId: string,
    resolution: 'EVENT_UPDATED' | 'EVENT_MERGED',
  ) => settle(reviewReport(reportId, adminId, { status: 'RESOLVED', resolution }));
  const mismatch = (result: { ok: true } | { ok: false; error: unknown }) =>
    result.ok
      ? 'ok'
      : result.error instanceof ConflictError
        ? (result.error.details as { reason?: string } | undefined)?.reason
        : outcomeOf(result);

  // Kill: `eq(adminAuditLog.targetType, 'event')` changed to another target type -> the edit is never found.
  it('an update_event written by updateAdminEvent after the report satisfies EVENT_UPDATED, not EVENT_MERGED', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const id = await seedReport({ eventId: event, reporterId: await makeUser() });

    expect(mismatch(await resolve(admin, id, 'EVENT_UPDATED'))).toBe('RESOLUTION_MISMATCH');
    await editEvent(admin, event);
    expect(mismatch(await resolve(admin, id, 'EVENT_MERGED'))).toBe('RESOLUTION_MISMATCH');
    expect(mismatch(await resolve(admin, id, 'EVENT_UPDATED'))).toBe('ok');
    expect(await report(id)).toMatchObject({ status: 'RESOLVED', resolution: 'EVENT_UPDATED' });
  });

  // Kill: `eq(adminAuditLog.targetId, eventId)` dropped -> another event's edit counts.
  it("another event's edit does not count", async () => {
    const admin = await makeUser('ADMIN');
    const [event, other] = [await makeEvent(), await makeEvent()];
    const id = await seedReport({ eventId: event, reporterId: await makeUser() });
    await editEvent(admin, other);

    expect(mismatch(await resolve(admin, id, 'EVENT_UPDATED'))).toBe('RESOLUTION_MISMATCH');
    expect((await report(id)).status).toBe('OPEN');
  });

  // Kill: the SQL bound `${adminAuditLog.createdAt} >= ${latest}::timestamptz` dropped. checkResolution's own
  // comparison works on Dates (milliseconds), so an edit microseconds before the report, in the same
  // millisecond, would then count. The bound is inclusive at full precision.
  it('an edit microseconds before the report in the same millisecond does not count; one at the same microsecond does', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const id = await reportAt({
      eventId: event,
      reporterId: await makeUser(),
      createdAt: '2004-01-01T00:00:00.000500Z',
    });
    const auditAt = (createdAt: string) =>
      db.insert(adminAuditLog).values({
        adminId: admin,
        action: 'update_event',
        targetType: 'event',
        targetId: event,
        details: {},
        createdAt: sql`${createdAt}::timestamptz`,
      });

    await auditAt('2004-01-01T00:00:00.000400Z');
    expect(mismatch(await resolve(admin, id, 'EVENT_UPDATED'))).toBe('RESOLUTION_MISMATCH');
    await auditAt('2004-01-01T00:00:00.000500Z');
    expect(mismatch(await resolve(admin, id, 'EVENT_UPDATED'))).toBe('ok');
  });

  it('an edit from before the report does not count', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    await editEvent(admin, event);
    const late = await seedReport({ eventId: event, reporterId: await makeUser() });

    expect(mismatch(await resolve(admin, late, 'EVENT_UPDATED'))).toBe('RESOLUTION_MISMATCH');
    expect((await report(late)).status).toBe('OPEN');
  });

  // T-E (LR-3 W-2): the window is anchored to the LATEST report closed. An edit between two reports
  // never saw the later one, so it can't answer it.
  it('reports at t1 and t3 with an edit at t2: bulk EVENT_UPDATED is a 409; after another edit (t4) it succeeds', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const t1 = await seedReport({ eventId: event, reporterId: await makeUser() });
    await editEvent(admin, event);
    const t3 = await seedReport({ eventId: event, reporterId: await makeUser() });
    const bulk = () =>
      settle(
        resolveReports(admin, {
          eventId: event,
          filedAtOrBefore: FAR_FUTURE,
          status: 'RESOLVED',
          resolution: 'EVENT_UPDATED',
        }),
      );

    expect(mismatch(await bulk())).toBe('RESOLUTION_MISMATCH');
    expect((await report(t1)).status).toBe('OPEN');
    expect((await report(t3)).status).toBe('OPEN');
    // Naming t3 alone is refused too: the only edit predates it.
    const named = await settle(
      resolveReports(admin, {
        eventId: event,
        reportIds: [t3],
        status: 'RESOLVED',
        resolution: 'EVENT_UPDATED',
      }),
    );
    expect(mismatch(named)).toBe('RESOLUTION_MISMATCH');

    await editEvent(admin, event);
    const done = await bulk();
    expect(mismatch(done)).toBe('ok');
    expect([...(done as { value: { reportIds: string[] } }).value.reportIds].sort()).toEqual(
      [t1, t3].sort(),
    );
  });

  // LR-3: the merge's per-report audit rows carry the deleted event's id in details.eventId; the lookup goes by
  // the merge_events row's target (the kept event). Kill: the 'event' target type, as above.
  it('a report that moved with a real merge resolves as EVENT_MERGED (and EVENT_UPDATED) on the kept event', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const moved = await seedReport({ eventId: merged, reporterId: await makeUser() });
    const onKeep = await seedReport({ eventId: keep, reporterId: await makeUser() });
    const answered = await seedReport({
      eventId: merged,
      reporterId: await makeUser(),
      reason: 'DUPLICATE',
      duplicateOfEventId: keep,
    });

    expect(mismatch(await resolve(admin, moved, 'EVENT_MERGED'))).toBe('RESOLUTION_MISMATCH');
    await mergeEvents(admin, { keepEventId: keep, mergeEventId: merged });
    expect(await report(moved)).toMatchObject({ eventId: keep, status: 'OPEN' });
    const [perReport] = await db
      .select()
      .from(adminAuditLog)
      .where(
        and(eq(adminAuditLog.targetId, answered), eq(adminAuditLog.action, 'report_resolved')),
      );
    expect(perReport?.details).toMatchObject({ eventId: merged, keptEventId: keep });

    expect(mismatch(await resolve(admin, moved, 'EVENT_MERGED'))).toBe('ok');
    expect(mismatch(await resolve(admin, onKeep, 'EVENT_UPDATED'))).toBe('ok');
    expect(await report(moved)).toMatchObject({ status: 'RESOLVED', resolution: 'EVENT_MERGED' });
  });
});

describe('the in-transaction actor check (claim 12)', () => {
  // Kill: the role read at the top of applyReview (`select({ role: users.role }) ... if (actor?.role !== 'ADMIN')`).
  it('an admin demoted after the request was authorized gets 403 from the transaction, and nothing is written', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const id = await seedReport({ eventId: event, reporterId: await makeUser() });
    // requireCurrentRole has already let the request through; the demotion commits before the transaction.
    await db.update(users).set({ role: 'PROMOTER' }).where(eq(users.id, admin));

    const single = await settle(reviewReport(id, admin, { status: 'DISMISSED' }));
    const bulk = await settle(
      resolveReports(admin, { eventId: event, filedAtOrBefore: FAR_FUTURE, status: 'DISMISSED' }),
    );

    expect(single.ok ? 'ok' : single.error).toBeInstanceOf(ForbiddenError);
    expect(bulk.ok ? 'ok' : bulk.error).toBeInstanceOf(ForbiddenError);
    expect(await report(id)).toMatchObject({ status: 'OPEN', reviewedBy: null });
    expect(await reviewAudit(admin)).toHaveLength(0);
    // The HTTP path refuses it earlier, in requireCurrentRole.
    const res = await http(admin).patch(`/admin/reports/${id}`, { status: 'DISMISSED' });
    expect(res.status).toBe(403);
  });
});

describe('the two-call unpublish and cancel flow (claim 13)', () => {
  it('PATCH the event to DRAFT, then bulk EVENT_UNPUBLISHED; before that, and on the wrong status, a 409 integrity failure', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const ids = [
      await seedReport({ eventId: event, reporterId: await makeUser(), reason: 'SCAM' }),
      await seedReport({ eventId: event, reporterId: await makeUser(), reason: 'SPAM' }),
    ];
    const shown = await newestShown(admin, event);
    const bulk = (resolution: string) =>
      http(admin).post('/admin/reports/resolve', {
        eventId: event,
        status: 'RESOLVED',
        resolution,
        filedAtOrBefore: shown,
      });

    for (const resolution of ['EVENT_UNPUBLISHED', 'EVENT_CANCELLED']) {
      const early = await bulk(resolution);
      expect({ status: early.status, details: early.body.error?.details }).toEqual({
        status: 409,
        details: { reason: 'RESOLUTION_MISMATCH', resolution },
      });
    }
    const single = await http(admin).patch(`/admin/reports/${ids[0]}`, {
      status: 'RESOLVED',
      resolution: 'EVENT_UNPUBLISHED',
    });
    expect(single.status).toBe(409);

    const view = await http(admin).get(`/admin/reports?eventId=${event}&limit=1`);
    const unpublish = await http(admin).patch(`/admin/events/${event}`, {
      expectedUpdatedAt: view.body.data[0].event.updatedAt,
      status: 'DRAFT',
    });
    expect(unpublish.status).toBe(200);

    expect((await bulk('EVENT_CANCELLED')).status).toBe(409);
    const done = await bulk('EVENT_UNPUBLISHED');
    expect(done.status).toBe(200);
    expect(done.body.data.resolvedCount).toBe(2);
    for (const id of ids) {
      expect(await report(id)).toMatchObject({
        status: 'RESOLVED',
        resolution: 'EVENT_UNPUBLISHED',
        reviewedBy: admin,
      });
    }
    // The resolved reports keep the draft from being deleted (D17), and it stays a draft.
    const del = await supertest(app)
      .delete(`/api/v1/admin/events/${event}`)
      .set('Authorization', bearer(admin));
    expect({ status: del.status, reason: del.body.error?.details?.reason }).toEqual({
      status: 409,
      reason: 'REFERENCED_DRAFT',
    });
  });

  it('PATCH the event to CANCELLED, then EVENT_CANCELLED; EVENT_UNPUBLISHED on a CANCELLED event is refused', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const id = await seedReport({ eventId: event, reporterId: await makeUser() });

    const view = await http(admin).get(`/admin/reports?eventId=${event}`);
    const cancel = await http(admin).patch(`/admin/events/${event}`, {
      expectedUpdatedAt: view.body.data[0].event.updatedAt,
      status: 'CANCELLED',
    });
    expect(cancel.status).toBe(200);

    const wrong = await http(admin).patch(`/admin/reports/${id}`, {
      status: 'RESOLVED',
      resolution: 'EVENT_UNPUBLISHED',
    });
    expect({ status: wrong.status, reason: wrong.body.error?.details?.reason }).toEqual({
      status: 409,
      reason: 'RESOLUTION_MISMATCH',
    });
    const right = await http(admin).patch(`/admin/reports/${id}`, {
      status: 'RESOLVED',
      resolution: 'EVENT_CANCELLED',
    });
    expect(right.status).toBe(200);
    expect(right.body.data).toMatchObject({
      status: 'RESOLVED',
      resolution: 'EVENT_CANCELLED',
      event: { status: 'CANCELLED' },
    });
  });
});

describe('the shared timestamp cursor on a pre-existing endpoint (claim 14)', () => {
  async function eventCreatedAt(title: string, createdAt: string): Promise<string> {
    const [row] = await db
      .insert(events)
      .values({
        title,
        slug: tagged('slug'),
        startsAt: new Date('2031-03-01T02:00:00Z'),
        status: 'PUBLISHED',
        timezone: 'America/New_York',
        primarySource: 'TICKETMASTER',
        confidence: 'TRUSTED_SOURCE',
        fieldProvenance: {},
        createdAt: new Date(createdAt),
      })
      .returning({ id: events.id });
    if (!row) throw new Error('event insert returned no row');
    return row.id;
  }

  // Kill: `!isStrictTimestamp(at)` in decodeTimestampIdCursor -> Postgres refuses the cast, a 500.
  it('GET /admin/events: year-0000 and six-digit-year cursors are 400s; millisecond cursors still page', async () => {
    const admin = await makeUser('ADMIN');
    const tag = tagged('cursor');
    const ids = [
      await eventCreatedAt(`${tag}-a`, '2030-01-01T00:00:00.001Z'),
      await eventCreatedAt(`${tag}-b`, '2030-01-01T00:00:00.002Z'),
      await eventCreatedAt(`${tag}-c`, '2030-01-01T00:00:00.003Z'),
    ];
    const list = (cursor?: string) =>
      http(admin).get(
        `/admin/events?q=${encodeURIComponent(tag)}&limit=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      );

    const walked: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const res = await list(cursor);
      expect(res.status).toBe(200);
      walked.push(...(res.body.data as { id: string }[]).map((row) => row.id));
      cursor = res.body.cursor ?? undefined;
      if (!cursor) break;
    }
    expect(walked).toEqual([...ids].reverse());

    const any = ids[0]!;
    for (const createdAt of [
      '0000-01-01T00:00:00.000Z',
      '+010000-01-01T00:00:00.000Z',
      '-000001-01-01T00:00:00.000Z',
    ]) {
      const res = await list(encodeCursor({ createdAt, id: any }));
      expect({ createdAt, status: res.status, code: res.body.error?.code }).toEqual({
        createdAt,
        status: 400,
        code: 'VALIDATION_ERROR',
      });
    }
    for (const [createdAt, count] of [
      ['0001-01-01T00:00:00.000Z', 0],
      ['9999-12-31T23:59:59.999Z', 1],
    ] as const) {
      const res = await list(encodeCursor({ createdAt, id: any }));
      expect({ createdAt, status: res.status, n: res.body.data?.length }).toEqual({
        createdAt,
        status: 200,
        n: count,
      });
    }
  });
});

describe('a bulk resolve without reportIds is bounded by filedAtOrBefore (LR-3 W-3)', () => {
  const resolve = (adminId: string, body: object) =>
    http(adminId).post('/admin/reports/resolve', { status: 'DISMISSED', ...body });
  const statuses = async (ids: string[]) =>
    Promise.all(ids.map(async (id) => (await report(id)).status));
  const at = (rest: string) => `2003-04-05T06:07:08.${rest}Z`;

  it('with neither reportIds nor filedAtOrBefore: 400, nothing closed', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const id = await seedReport({ eventId: event, reporterId: await makeUser() });

    const res = await resolve(admin, { eventId: event });
    expect({ status: res.status, code: res.body.error?.code }).toEqual({
      status: 400,
      code: 'VALIDATION_ERROR',
    });
    expect(JSON.stringify(res.body.error.details)).toContain('filedAtOrBefore');
    expect((await report(id)).status).toBe('OPEN');
  });

  it('a microsecond bound is exact: a report later in the same millisecond, and the next millisecond, stay OPEN', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const ids: string[] = [];
    for (const rest of ['789100', '789200', '789300', '790000']) {
      ids.push(
        await reportAt({ eventId: event, reporterId: await makeUser(), createdAt: at(rest) }),
      );
    }

    const res = await resolve(admin, { eventId: event, filedAtOrBefore: at('789200') });
    expect(res.status).toBe(200);
    expect([...res.body.data.reportIds].sort()).toEqual([ids[0], ids[1]].sort());
    expect(await statuses(ids)).toEqual(['DISMISSED', 'DISMISSED', 'OPEN', 'OPEN']);
  });

  // The documented rule (packages/types BulkReviewReportsInput.filedAtOrBefore): a bound with up to 3 fraction
  // digits covers its whole millisecond, so a createdAt copied from the API (millisecond ISO) still covers the
  // report it came from (.123456 shows as .123). The flip side, a 1 ms tolerance: a report filed later in that
  // same millisecond closes too; only the next millisecond is protected.
  it('a millisecond bound (a createdAt copied from the API) covers its whole millisecond; .124001 stays OPEN', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const seen = await reportAt({
      eventId: event,
      reporterId: await makeUser(),
      createdAt: at('123456'),
    });
    const shown = await newestShown(admin, event);
    expect(shown).toBe(at('123'));
    // Filed after the admin looked: one later in the same millisecond, one in the next.
    const sameMs = await reportAt({
      eventId: event,
      reporterId: await makeUser(),
      createdAt: at('123900'),
    });
    const nextMs = await reportAt({
      eventId: event,
      reporterId: await makeUser(),
      createdAt: at('124001'),
    });

    const res = await resolve(admin, { eventId: event, filedAtOrBefore: shown });
    expect(res.status).toBe(200);
    expect(await statuses([seen, sameMs, nextMs])).toEqual(['DISMISSED', 'DISMISSED', 'OPEN']);
  });

  // Known gap R-1 (LR-3; P18 handles it in the UI): the bound is a filing time, not "what the admin saw".
  // A report older than the bound that a merge moved onto the event after the admin looked is closed too.
  // This pins the current behaviour; it is not an endorsement of it.
  it('R-1: an older report moved in by a merge after the admin looked IS closed by the bound', async () => {
    const admin = await makeUser('ADMIN');
    const [keep, merged] = [await makeEvent(), await makeEvent()];
    const movedIn = await reportAt({
      eventId: merged,
      reporterId: await makeUser(),
      createdAt: '2003-01-01T00:00:00.000001Z',
    });
    const seen = await reportAt({
      eventId: keep,
      reporterId: await makeUser(),
      createdAt: '2003-02-01T00:00:00.000001Z',
    });
    const shown = await newestShown(admin, keep);
    await mergeEvents(await makeUser('ADMIN'), { keepEventId: keep, mergeEventId: merged });
    expect(await report(movedIn)).toMatchObject({ eventId: keep, status: 'OPEN' });

    const res = await resolve(admin, { eventId: keep, filedAtOrBefore: shown });
    expect(res.status).toBe(200);
    expect([...res.body.data.reportIds].sort()).toEqual([movedIn, seen].sort());
    expect(await statuses([movedIn, seen])).toEqual(['DISMISSED', 'DISMISSED']);
  });

  it('reportIds wins over filedAtOrBefore; a bound older than every report closes nothing', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const old = await reportAt({
      eventId: event,
      reporterId: await makeUser(),
      createdAt: '2003-01-01T00:00:00.000001Z',
    });
    const recent = await reportAt({
      eventId: event,
      reporterId: await makeUser(),
      createdAt: '2003-06-01T00:00:00.000001Z',
    });
    const before = '2002-12-31T23:59:59.999999Z';

    const none = await resolve(admin, { eventId: event, filedAtOrBefore: before });
    expect({ status: none.status, data: none.body.data }).toEqual({
      status: 200,
      data: { resolvedCount: 0, reportIds: [] },
    });
    const named = await resolve(admin, {
      eventId: event,
      reportIds: [recent],
      filedAtOrBefore: before,
    });
    expect(named.body.data).toEqual({ resolvedCount: 1, reportIds: [recent] });
    expect(await statuses([old, recent])).toEqual(['OPEN', 'DISMISSED']);
  });

  it('a bound that is not a strict UTC timestamp is a 400 before any query', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const id = await seedReport({ eventId: event, reporterId: await makeUser() });
    for (const bound of [
      '2026-02-30T00:00:00Z',
      '2026-11-14T12:00:00.1234567Z',
      '2026-11-14T12:00:00+00:00',
      '2026-11-14',
      '0000-01-01T00:00:00Z',
      `2026-11-14T12:00:00Z${String.fromCharCode(0)}`,
    ]) {
      const res = await resolve(admin, { eventId: event, filedAtOrBefore: bound });
      expect({ bound: JSON.stringify(bound), status: res.status }).toEqual({
        bound: JSON.stringify(bound),
        status: 400,
      });
    }
    expect((await report(id)).status).toBe('OPEN');
  });
});

describe('strict cursor timestamps on every timestamp-cursor endpoint (T-B, LR-3 W-4)', () => {
  it('rolled-over dates, a trailing NUL and other forged forms are 400s, never 500s; the edge years the validator accepts cast and page', async () => {
    const admin = await makeUser('ADMIN');
    const id = '00000000-0000-4000-8000-000000000001';
    const endpoints: [string, string][] = [
      ['/admin/reports', 'createdAt'],
      ['/admin/reports/queue', 'oldestOpenAt'],
      ['/notifications', 'createdAt'],
      ['/users/me/reports', 'createdAt'],
    ];
    const bad = [
      '2026-02-30T00:00:00Z',
      '2026-04-31T12:00:00.000Z',
      `2026-11-14T12:00:00.000Z${String.fromCharCode(0)}`,
      '2026-11-14T12:00:00.000+05:00',
      '2026-11-14 12:00:00Z',
      '2026-11-14T12:00:00.1234567Z',
      '0000-01-01T00:00:00Z',
      '+010000-01-01T00:00:00.000Z',
    ];
    const edges = ['0001-01-01T00:00:00Z', '0050-06-15T12:00:00.5Z', '9999-12-31T23:59:59.999999Z'];
    // Postgres itself takes every edge form (a direct cast, no app code in between).
    for (const value of edges) {
      const { rows } = await pool.query<{ ok: boolean }>(
        'SELECT $1::timestamptz IS NOT NULL AS ok',
        [value],
      );
      expect([value, rows[0]?.ok]).toEqual([value, true]);
    }
    const withCursor = (path: string, field: string, value: string) =>
      http(admin).get(`${path}?cursor=${encodeURIComponent(encodeCursor({ [field]: value, id }))}`);

    const seen: unknown[] = [];
    for (const [path, field] of endpoints) {
      for (const value of bad) {
        const res = await withCursor(path, field, value);
        seen.push([path, JSON.stringify(value), res.status, res.body.error?.code]);
      }
    }
    expect(seen).toEqual(
      endpoints.flatMap(([path]) =>
        bad.map((value) => [path, JSON.stringify(value), 400, 'VALIDATION_ERROR']),
      ),
    );
    for (const [path, field] of endpoints) {
      for (const value of ['2026-11-14T12:00:00.123456Z', ...edges]) {
        const res = await withCursor(path, field, value);
        expect([path, value, res.status]).toEqual([path, value, 200]);
      }
    }
  });
});

describe('bulk resolve at scale (T-C, LR-3 W-5)', () => {
  // 13,200 audit rows x 5 columns would be 66,000 bind parameters in one INSERT, past Postgres's 65,535.
  it('a bounded default bulk closes 13,200 OPEN reports in one transaction, one audit row each', async () => {
    const admin = await makeUser('ADMIN');
    const event = await makeEvent();
    const tag = tagged('bulk');
    const n = 13_200;
    try {
      await pool.query(
        "INSERT INTO users (email, display_name) SELECT $1 || '-' || g || '@example.test', $1 || '-' || g " +
          'FROM generate_series(1, $2::int) g',
        [tag, n],
      );
      await pool.query(
        'INSERT INTO event_reports (event_id, reporter_id, reason, event_snapshot) ' +
          "SELECT $1, id, 'SPAM', '{}'::jsonb FROM users WHERE email LIKE $2",
        [event, `${tag}-%`],
      );

      const filedAtOrBefore = await newestShown(admin, event);
      // Every statement the request sends, as node-postgres sees it (text and bound values).
      const sent: { text: string; values: unknown[] }[] = [];
      const spy = vi.spyOn(Client.prototype, 'query').mockImplementation(function (
        this: Client,
        ...args: unknown[]
      ) {
        const [first, second] = args as [
          string | { text?: string; values?: unknown[] },
          unknown[] | undefined,
        ];
        const text = typeof first === 'string' ? first : (first?.text ?? '');
        // drizzle sends (config, values); a bare config may carry its own values.
        const values = second ?? (typeof first === 'string' ? undefined : first?.values) ?? [];
        sent.push({ text, values });
        return (originalQuery as (...a: unknown[]) => unknown).apply(this, args);
      } as typeof Client.prototype.query);
      let res: supertest.Response;
      try {
        res = await http(admin).post('/admin/reports/resolve', {
          eventId: event,
          status: 'DISMISSED',
          filedAtOrBefore,
        });
      } finally {
        spy.mockRestore();
      }

      expect(res.status).toBe(200);
      // 13,200 rows in chunks of AUDIT_CHUNK_SIZE (1,000): 14 inserts, none past the parameter limit.
      const auditInserts = sent.filter((q) => /^insert into "admin_audit_log"/i.test(q.text));
      expect(auditInserts.map((q) => q.values.length)).toEqual([
        ...Array<number>(13).fill(5_000),
        1_000,
      ]);
      // The report UPDATE binds the ids as one text parameter, split and cast in SQL.
      const updates = sent.filter((q) => /^update "event_reports"/i.test(q.text));
      expect(updates).toHaveLength(1);
      expect(updates[0]!.text).toContain('string_to_array');
      expect(updates[0]!.values.length).toBeLessThan(10);
      const idList = updates[0]!.values.find(
        (value) => typeof value === 'string' && value.split(',').length === n,
      );
      expect(idList).toBeDefined();
      expect(res.body.data.resolvedCount).toBe(n);
      expect(new Set(res.body.data.reportIds).size).toBe(n);
      const { rows } = await pool.query<{ open: number; audit: number; targets: number }>(
        "SELECT (SELECT count(*)::int FROM event_reports WHERE event_id = $1 AND status = 'OPEN') AS open, " +
          "(SELECT count(*)::int FROM admin_audit_log WHERE admin_id = $2 AND action = 'report_dismissed') AS audit, " +
          '(SELECT count(DISTINCT target_id)::int FROM admin_audit_log ' +
          "WHERE admin_id = $2 AND action = 'report_dismissed') AS targets",
        [event, admin],
      );
      expect(rows[0]).toEqual({ open: 0, audit: n, targets: n });
    } finally {
      await pool.query('DELETE FROM admin_audit_log WHERE admin_id = $1', [admin]);
      await pool.query('DELETE FROM event_reports WHERE event_id = $1', [event]);
      await pool.query('DELETE FROM users WHERE email LIKE $1', [`${tag}-%`]);
    }
  }, 120_000);
});
