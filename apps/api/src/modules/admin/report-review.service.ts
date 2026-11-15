import { and, asc, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import {
  REPORT_REASONS,
  type AdminReportView as AdminReportViewWire,
  type BulkReviewReportsResult,
  type EventStatus,
  type ReportEventSnapshot,
  type ReportQueueItem,
  type ReportReason,
  type ReportResolution,
} from '@the-drop/types';
import { db } from '../../db/client';
import { adminAuditLog } from '../../db/schema/admin';
import { eventSources } from '../../db/schema/event-sources';
import { events } from '../../db/schema/events';
import { eventReports } from '../../db/schema/reports';
import { communitySubmissions } from '../../db/schema/submissions';
import { users } from '../../db/schema/users';
import { venues } from '../../db/schema/venues';
import type { DbTx } from '../../dedup/types';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';
import { decodeTimestampIdCursor, encodeCursor, parseLimit } from '../../utils/pagination';
import { isDeadlockDetected } from '../../utils/pg-error';
import { logAdminActions } from './audit';
import type {
  BulkResolveBody,
  ListReportsQuery,
  QueueQuery,
  ReviewReportBody,
} from './report-review.validation';

export const SEVERE_REASONS: readonly ReportReason[] = ['SPAM', 'SCAM', 'INAPPROPRIATE'];

// The same message report.service.ts and event-merge.service.ts use for a deadlock victim.
const RETRY_MESSAGE = 'Another change was in progress; retry';

// --- Integrity check (F3.5 step 3) -------------------------------------------------------------------

/** An admin_audit_log row for the event, as far as checkResolution needs it. */
export interface ResolutionAuditRow {
  action: string;
  createdAt: Date;
}

export type ResolutionCheck = { ok: true } | { ok: false; message: string };

/**
 * Ties a resolution to the edit, cancel, unpublish or merge it claims, so a mis-click can't mark a
 * report fixed when nothing changed. Pure: the caller supplies the event's status and its audit rows
 * (looked up by the audit row's target, the event, never by a report id in `details`).
 *
 * | Resolution          | Requires                                                                |
 * | EVENT_CANCELLED     | event status CANCELLED                                                  |
 * | EVENT_UNPUBLISHED   | event status DRAFT                                                      |
 * | EVENT_UPDATED       | an `update_event` or `merge_events` row, created_at >= latest report    |
 * | EVENT_MERGED        | a `merge_events` row, created_at >= latest report                       |
 * | ALREADY_FIXED       | nothing                                                                 |
 *
 * `merge_events` rows target the KEPT event (event-merge.service.ts), and the merge repoints the merged
 * event's reports onto it in the same transaction, so a report's current event_id is the audit target.
 * The window is inclusive and anchored to the LATEST report being closed: "every report closed has a
 * qualifying edit or merge at or after it" is max(audit.created_at) >= max(report.created_at). (An edit
 * between two reports would otherwise cover the later one, which it never saw.) Audit `created_at` is the
 * transaction's start time (`now()`).
 */
export function checkResolution(
  resolution: ReportResolution,
  eventStatus: EventStatus,
  auditRows: readonly ResolutionAuditRow[],
  latestReportAt: Date,
): ResolutionCheck {
  const since = latestReportAt.getTime();
  const after = (actions: readonly string[]) =>
    auditRows.some((row) => actions.includes(row.action) && row.createdAt.getTime() >= since);

  switch (resolution) {
    case 'EVENT_CANCELLED':
      return eventStatus === 'CANCELLED'
        ? { ok: true }
        : { ok: false, message: 'EVENT_CANCELLED needs the event to be cancelled first' };
    case 'EVENT_UNPUBLISHED':
      return eventStatus === 'DRAFT'
        ? { ok: true }
        : {
            ok: false,
            message: 'EVENT_UNPUBLISHED needs the event to be unpublished (draft) first',
          };
    case 'EVENT_UPDATED':
      return after(['update_event', 'merge_events'])
        ? { ok: true }
        : {
            ok: false,
            message:
              'EVENT_UPDATED needs an admin edit or merge of the event after the report was filed',
          };
    case 'EVENT_MERGED':
      return after(['merge_events'])
        ? { ok: true }
        : {
            ok: false,
            message: 'EVENT_MERGED needs a merge into this event after the report was filed',
          };
    case 'ALREADY_FIXED':
      return { ok: true };
  }
}

// --- Views -------------------------------------------------------------------------------------------

/** AdminReportView as the service returns it: timestamps are Dates until Express serializes them. */
export type AdminReportView = Omit<AdminReportViewWire, 'createdAt' | 'reviewedAt' | 'event'> & {
  createdAt: Date;
  reviewedAt: Date | null;
  event: Omit<AdminReportViewWire['event'], 'startsAt' | 'updatedAt'> & {
    startsAt: Date;
    updatedAt: Date;
  };
};

export interface AdminReportsResult {
  data: AdminReportView[];
  cursor: string | null;
}

export interface ReportQueueResult {
  data: ReportQueueItem[];
  cursor: string | null;
}

type Submitter = ReportQueueItem['submitters'][number];

/**
 * A timestamptz as ISO text with microseconds, in UTC. Cursors carry this instead of a JS Date
 * (milliseconds), so a keyset comparison against a microsecond column is exact: with milliseconds, the
 * row a page ended on can reappear or a neighbour in the same millisecond can be skipped.
 */
const isoMicros = (value: SQL | typeof eventReports.createdAt): SQL<string> =>
  sql<string>`to_char(${value} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const reviewer = alias(users, 'reviewer');
const reporter = alias(users, 'reporter');

interface ReporterStats {
  open: number;
  resolved: number;
  dismissed: number;
}

/** One grouped query for every reporter on the page. */
async function reporterStats(reporterIds: string[]): Promise<Map<string, ReporterStats>> {
  const stats = new Map<string, ReporterStats>();
  if (reporterIds.length === 0) return stats;
  const rows = await db
    .select({
      reporterId: eventReports.reporterId,
      open: sql<number>`(count(*) filter (where ${eventReports.status} = 'OPEN'))::int`,
      resolved: sql<number>`(count(*) filter (where ${eventReports.status} = 'RESOLVED'))::int`,
      dismissed: sql<number>`(count(*) filter (where ${eventReports.status} = 'DISMISSED'))::int`,
    })
    .from(eventReports)
    .where(inArray(eventReports.reporterId, reporterIds))
    .groupBy(eventReports.reporterId);
  for (const row of rows) {
    stats.set(row.reporterId, { open: row.open, resolved: row.resolved, dismissed: row.dismissed });
  }
  return stats;
}

/** Two set-based queries: the page of reports (reporter, reviewer and live event joined), then stats. */
async function selectReportViews(
  where: SQL | undefined,
  limit: number,
): Promise<{ views: AdminReportView[]; cursorAts: string[] }> {
  const rows = await db
    .select({
      report: eventReports,
      cursorAt: isoMicros(eventReports.createdAt),
      liveTitle: events.title,
      liveSlug: events.slug,
      liveStatus: events.status,
      liveStartsAt: events.startsAt,
      liveUpdatedAt: events.updatedAt,
      reporterId: reporter.id,
      reporterName: reporter.displayName,
      reporterRole: reporter.role,
      reviewerId: reviewer.id,
      reviewerName: reviewer.displayName,
    })
    .from(eventReports)
    .innerJoin(events, eq(events.id, eventReports.eventId))
    .innerJoin(reporter, eq(reporter.id, eventReports.reporterId))
    .leftJoin(reviewer, eq(reviewer.id, eventReports.reviewedBy))
    .where(where)
    .orderBy(desc(eventReports.createdAt), desc(eventReports.id))
    .limit(limit);
  if (rows.length === 0) return { views: [], cursorAts: [] };

  const stats = await reporterStats([...new Set(rows.map((row) => row.reporterId))]);

  const views = rows.map((row): AdminReportView => {
    const { report } = row;
    return {
      id: report.id,
      eventId: report.eventId,
      reason: report.reason,
      details: report.details,
      duplicateOfEventId: report.duplicateOfEventId,
      status: report.status,
      resolution: report.resolution,
      createdAt: report.createdAt,
      reviewedAt: report.reviewedAt,
      eventSnapshot: report.eventSnapshot as ReportEventSnapshot,
      reporter: {
        id: row.reporterId,
        displayName: row.reporterName,
        role: row.reporterRole,
        stats: stats.get(row.reporterId) ?? { open: 0, resolved: 0, dismissed: 0 },
      },
      resolutionNote: report.resolutionNote,
      reviewedBy:
        row.reviewerId === null || row.reviewerName === null
          ? null
          : { id: row.reviewerId, displayName: row.reviewerName },
      // Live values. updatedAt is a Date, serialized the way the admin events API serializes its token
      // (millisecond ISO text); the event PATCH still compares at millisecond precision.
      event: {
        id: report.eventId,
        title: row.liveTitle,
        slug: row.liveSlug,
        status: row.liveStatus,
        startsAt: row.liveStartsAt,
        updatedAt: row.liveUpdatedAt,
      },
    };
  });
  return { views, cursorAts: rows.map((row) => row.cursorAt) };
}

export async function listAdminReports(opts: ListReportsQuery): Promise<AdminReportsResult> {
  const limit = parseLimit(opts.limit);
  const cursorData = opts.cursor ? decodeTimestampIdCursor(opts.cursor, 'createdAt') : undefined;

  const conditions: SQL[] = [];
  if (opts.eventId) conditions.push(eq(eventReports.eventId, opts.eventId));
  if (opts.reporterId) conditions.push(eq(eventReports.reporterId, opts.reporterId));
  if (opts.status) conditions.push(eq(eventReports.status, opts.status));
  if (opts.reason) conditions.push(eq(eventReports.reason, opts.reason));
  if (cursorData) {
    conditions.push(
      sql`(${eventReports.createdAt}, ${eventReports.id}) < (${cursorData.at}::timestamptz, ${cursorData.id}::uuid)`,
    );
  }

  const { views, cursorAts } = await selectReportViews(and(...conditions), limit + 1);
  const hasMore = views.length > limit;
  const data = hasMore ? views.slice(0, limit) : views;
  const last = data[data.length - 1];
  const lastAt = cursorAts[data.length - 1];
  const cursor =
    hasMore && last && lastAt ? encodeCursor({ createdAt: lastAt, id: last.id }) : null;
  return { data, cursor };
}

/**
 * Events with at least one OPEN report, oldest open report first. Two set-based queries however long the
 * page is: the grouped query (counts, flags and reason counts in one pass over idx_event_reports_open),
 * then the submitters of the page's events. `openCount`, `reasonCounts` and `severe` always describe ALL of
 * an event's OPEN reports; the `reason` and `severe` filters only choose which events appear.
 * `severe=false` means "no OPEN SPAM/SCAM/INAPPROPRIATE report".
 */
export async function listReportQueue(opts: QueueQuery): Promise<ReportQueueResult> {
  const limit = parseLimit(opts.limit);
  const cursorData = opts.cursor ? decodeTimestampIdCursor(opts.cursor, 'oldestOpenAt') : undefined;

  const reasonCount = (reason: ReportReason) =>
    sql<number>`(count(*) filter (where ${eventReports.reason} = ${reason}))::int`;
  const severeAny = sql`bool_or(${eventReports.reason} in (${sql.join(
    SEVERE_REASONS.map((reason) => sql`${reason}`),
    sql`, `,
  )}))`;
  const oldest = sql`min(${eventReports.createdAt})`;

  const having: SQL[] = [];
  if (opts.reason) having.push(sql`${reasonCount(opts.reason)} > 0`);
  if (opts.severe === true) having.push(severeAny);
  if (opts.severe === false) having.push(sql`not ${severeAny}`);
  if (cursorData) {
    having.push(
      sql`(${oldest}, ${eventReports.eventId}) > (${cursorData.at}::timestamptz, ${cursorData.id}::uuid)`,
    );
  }

  const rows = await db
    .select({
      eventId: eventReports.eventId,
      title: events.title,
      slug: events.slug,
      status: events.status,
      startsAt: events.startsAt,
      primarySource: events.primarySource,
      venueId: venues.id,
      venueName: venues.name,
      venueCity: venues.city,
      openCount: sql<number>`count(*)::int`,
      distinctReporters: sql<number>`count(distinct ${eventReports.reporterId})::int`,
      severe: sql<boolean>`${severeAny}`,
      oldestAt: isoMicros(oldest),
      latestAt: isoMicros(sql`max(${eventReports.createdAt})`),
      reasons: sql<Record<string, number>>`jsonb_build_object(${sql.join(
        REPORT_REASONS.flatMap((reason) => [sql`${reason}::text`, reasonCount(reason)]),
        sql`, `,
      )})`,
    })
    .from(eventReports)
    .innerJoin(events, eq(events.id, eventReports.eventId))
    .leftJoin(venues, eq(venues.id, events.venueId))
    .where(eq(eventReports.status, 'OPEN'))
    // events.id and venues.id are primary keys, so the other selected columns of each follow from them.
    .groupBy(eventReports.eventId, events.id, venues.id)
    .having(and(...having))
    .orderBy(asc(oldest), asc(eventReports.eventId))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const submitters = await submittersByEvent(page.map((row) => row.eventId));

  const data = page.map((row): ReportQueueItem => {
    const reasonCounts: Partial<Record<ReportReason, number>> = {};
    for (const reason of REPORT_REASONS) {
      const n = row.reasons[reason];
      if (typeof n === 'number' && n > 0) reasonCounts[reason] = n;
    }
    return {
      event: {
        id: row.eventId,
        title: row.title,
        slug: row.slug,
        status: row.status,
        startsAt: row.startsAt.toISOString(),
        primarySource: row.primarySource,
        venue:
          row.venueId === null || row.venueName === null || row.venueCity === null
            ? null
            : { id: row.venueId, name: row.venueName, city: row.venueCity },
      },
      openCount: row.openCount,
      distinctReporters: row.distinctReporters,
      reasonCounts,
      severe: row.severe,
      oldestOpenAt: new Date(row.oldestAt).toISOString(),
      latestOpenAt: new Date(row.latestAt).toISOString(),
      submitters: submitters.get(row.eventId) ?? [],
    };
  });

  const last = page[page.length - 1];
  const cursor =
    hasMore && last ? encodeCursor({ oldestOpenAt: last.oldestAt, id: last.eventId }) : null;
  return { data, cursor };
}

/**
 * Who submitted each event, for community-sourced events: event_sources(COMMUNITY).external_id is the
 * community_submissions id (submission-conversion.ts). One query for the whole page; the event filter keeps
 * the join small.
 */
async function submittersByEvent(eventIds: string[]): Promise<Map<string, Submitter[]>> {
  const result = new Map<string, Submitter[]>();
  if (eventIds.length === 0) return result;
  const rows = await db
    .select({
      eventId: eventSources.eventId,
      userId: users.id,
      displayName: users.displayName,
      role: users.role,
    })
    .from(eventSources)
    .innerJoin(
      communitySubmissions,
      // The CASE keeps the primary-key index usable and never casts a non-uuid external_id.
      sql`${communitySubmissions.id} = case when ${eventSources.externalId} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then ${eventSources.externalId}::uuid end`,
    )
    .innerJoin(users, eq(users.id, communitySubmissions.submitterId))
    .where(and(inArray(eventSources.eventId, eventIds), eq(eventSources.sourceType, 'COMMUNITY')))
    .orderBy(asc(communitySubmissions.createdAt), asc(communitySubmissions.id));
  for (const row of rows) {
    const list = result.get(row.eventId) ?? [];
    if (!list.some((s) => s.id === row.userId)) {
      list.push({ id: row.userId, displayName: row.displayName, role: row.role });
    }
    result.set(row.eventId, list);
  }
  return result;
}

// --- Review (single and bulk) ------------------------------------------------------------------------

type Scope =
  | { kind: 'single'; reportId: string }
  | { kind: 'bulk'; eventId: string; reportIds?: string[]; filedAtOrBefore?: string };

/**
 * `created_at <= bound` at the precision the bound was written in. API timestamps are millisecond ISO text,
 * so a bound the admin copied from a report's `createdAt` (.123) must still cover that report (.123456):
 * compare it against the millisecond-truncated column. A microsecond bound compares at full precision.
 */
function filedAtOrBeforeCondition(bound: string): SQL {
  const digits = /\.(\d+)Z$/.exec(bound)?.[1]?.length ?? 0;
  return digits <= 3
    ? sql`date_trunc('milliseconds', ${eventReports.createdAt}) <= ${bound}::timestamptz`
    : sql`${eventReports.createdAt} <= ${bound}::timestamptz`;
}

/** Audit rows per INSERT: 5 bind parameters each, far under Postgres's 65,535-parameter limit. */
export const AUDIT_CHUNK_SIZE = 1000;

interface Decision {
  status: 'RESOLVED' | 'DISMISSED';
  resolution?: ReportResolution;
  note?: string;
}

/**
 * Closes reports, single or bulk, in one transaction.
 *
 * Statement order (the first is the review actor check, the rest is the lock order):
 *   1. the actor's role, unlocked: `requireCurrentRole` covers the request, this covers the transaction;
 *   2. single only: the report's event id, unlocked;
 *   3. the event, FOR SHARE;
 *   4. the event's reports, FOR UPDATE, ordered by id;
 *   5. the audit lookup (plain read), the report UPDATE, the audit insert.
 *
 * Why event first, then reports (the reverse of F3.5's step order as written; addendum "P15, W-1"):
 * merge locks the event and then its reports, so resolve must too.
 *
 * Deadlock reasoning. Resolve takes no dedup lock, so the dedup-lock-first rule does not apply. It takes no
 * lock but those two (plus FOR KEY SHARE on the admin's users row through the reviewed_by FK and the audit
 * insert), event first, so:
 *   - mergeEvents (dedup -> merged event FOR UPDATE -> kept event FOR NO KEY UPDATE -> report updates),
 *     deleteAdminEvent (dedup -> event FOR UPDATE) and updateAdminEvent (event FOR NO KEY UPDATE, dedup
 *     first only when the body names venueId) each take the event lock before any report row. FOR SHARE
 *     conflicts with all three, so whichever side reaches the event first makes the other wait there. If
 *     resolve is the one waiting it holds no lock at all; if the other is waiting it holds the dedup lock
 *     and possibly the other event of a merge, and resolve never waits on either. A report row can only be
 *     held by a transaction that owns that event's lock in a mode excluding our FOR SHARE (merge) or by
 *     another resolve, so once we hold FOR SHARE nobody conflicting holds one of this event's report rows.
 *     One exception: merge step 5 updates reports on THIRD events (duplicate_of_event_id = merged event)
 *     without locking those events, so it can hold rows of an event we are resolving. It first locks them
 *     `ORDER BY id FOR UPDATE` (event-merge.service.ts), and we lock in id order too, so the two take
 *     overlapping rows in the same order and cannot cross.
 *   - createReport takes FOR KEY SHARE on the events (the FK), compatible with FOR SHARE, plus its own new
 *     row and unique-index entry. A new row is invisible to our FOR UPDATE, so we never wait for it. It can
 *     wait for us (its unique-index check against a row we have closed), never the reverse.
 *   - another resolve: FOR SHARE is compatible with FOR SHARE, and both lock reports in id order, so
 *     overlapping sets are never taken in opposite orders.
 * A 40P01 is still mapped to the repo's retryable 409, outside the transaction (it has rolled back).
 *
 * Reports are locked through `event_id = $eventId`: a report cannot leave its event while we hold the event
 * FOR SHARE (only a merge of that event repoints it, and that needs the event FOR UPDATE), and a foreign
 * report is never locked, so a bad `reportIds` takes no lock out of order. Reports closed by someone else
 * meanwhile are skipped: after waiting for a row lock Postgres re-checks the WHERE against the newest row
 * version (READ COMMITTED), and the status is checked again in code.
 */
async function reviewReports(
  adminId: string,
  scope: Scope,
  decision: Decision,
): Promise<{ eventId: string; changedIds: string[] }> {
  try {
    return await db.transaction((tx) => applyReview(tx, adminId, scope, decision));
  } catch (err) {
    if (isDeadlockDetected(err)) throw new ConflictError(RETRY_MESSAGE);
    throw err;
  }
}

async function applyReview(
  tx: DbTx,
  adminId: string,
  scope: Scope,
  decision: Decision,
): Promise<{ eventId: string; changedIds: string[] }> {
  // 1. Plain read, no lock; it must stay the transaction's first statement.
  const [actor] = await tx
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, adminId))
    .limit(1);
  if (actor?.role !== 'ADMIN') throw new ForbiddenError('Required role: ADMIN');

  // 2. A PATCH names a report, but the lock order starts at its event.
  let eventId: string;
  if (scope.kind === 'single') {
    const [probe] = await tx
      .select({ eventId: eventReports.eventId })
      .from(eventReports)
      .where(eq(eventReports.id, scope.reportId))
      .limit(1);
    if (!probe) throw new NotFoundError('Report not found');
    eventId = probe.eventId;
  } else {
    eventId = scope.eventId;
  }

  // 3. The event, FOR SHARE.
  const [event] = await tx
    .select({ id: events.id, status: events.status })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1)
    .for('share');
  if (!event) {
    // The report existed a moment ago, so a merge moved it and deleted this event in between.
    if (scope.kind === 'single') throw new ConflictError(RETRY_MESSAGE);
    throw new NotFoundError('Event not found');
  }

  // 4. The reports, FOR UPDATE, in id order.
  const explicitIds = scope.kind === 'single' ? [scope.reportId] : scope.reportIds;
  const locked = await tx
    .select({
      id: eventReports.id,
      status: eventReports.status,
      // Microsecond text, so the audit window compares at full precision (a JS Date is milliseconds).
      createdAt: isoMicros(eventReports.createdAt),
    })
    .from(eventReports)
    .where(
      explicitIds
        ? and(eq(eventReports.eventId, eventId), inArray(eventReports.id, explicitIds))
        : and(
            eq(eventReports.eventId, eventId),
            eq(eventReports.status, 'OPEN'),
            // Bulk default: only what the admin's screen showed. reportIds wins when both are given.
            scope.kind === 'bulk' && scope.filedAtOrBefore
              ? filedAtOrBeforeCondition(scope.filedAtOrBefore)
              : undefined,
          ),
    )
    .orderBy(asc(eventReports.id))
    .for('update');

  if (explicitIds && locked.length !== explicitIds.length) {
    // Not found under this event: unknown, or another event's report. Nothing foreign was locked.
    if (scope.kind === 'single') throw new NotFoundError('Report not found');
    throw new ValidationError('reportIds must all be reports of eventId', { field: 'reportIds' });
  }

  const open = locked.filter((row) => row.status === 'OPEN');
  if (open.length === 0) {
    if (scope.kind === 'single') throw new ConflictError('Report has already been reviewed');
    return { eventId, changedIds: [] };
  }

  // 5. Integrity check, then write.
  if (decision.status === 'RESOLVED') {
    const resolution = decision.resolution;
    if (!resolution) throw new ValidationError('resolution is required', { field: 'resolution' });
    // Fixed-width UTC text with microseconds, so the lexicographic max is the chronological max.
    const latest = open.reduce((max, row) => (row.createdAt > max ? row.createdAt : max), '');
    // Only these two resolutions read the audit log; the others look at the event's status alone.
    const needsAudit = resolution === 'EVENT_UPDATED' || resolution === 'EVENT_MERGED';
    // By the audit row's target (the event), via idx_audit_log_target. Never by details.eventId: a merge's
    // per-report rows record the event id from before the repoint. The newest row per action is enough.
    const auditRows = !needsAudit
      ? []
      : await tx
          .select({
            action: adminAuditLog.action,
            createdAt: sql<Date>`max(${adminAuditLog.createdAt})`.mapWith(adminAuditLog.createdAt),
          })
          .from(adminAuditLog)
          .where(
            and(
              eq(adminAuditLog.targetType, 'event'),
              eq(adminAuditLog.targetId, eventId),
              inArray(adminAuditLog.action, ['update_event', 'merge_events']),
              sql`${adminAuditLog.createdAt} >= ${latest}::timestamptz`,
            ),
          )
          .groupBy(adminAuditLog.action);
    const check = checkResolution(resolution, event.status, auditRows, new Date(latest));
    if (!check.ok) {
      throw new ConflictError(check.message, { reason: 'RESOLUTION_MISMATCH', resolution });
    }
  }

  const note = decision.note && decision.note.trim() !== '' ? decision.note : null;
  const resolution = decision.status === 'RESOLVED' ? (decision.resolution ?? null) : null;
  const updated = await tx
    .update(eventReports)
    .set({
      status: decision.status,
      resolution,
      resolutionNote: note,
      reviewedBy: adminId,
      reviewedAt: sql`now()`,
    })
    .where(
      and(
        // One array parameter however many reports: a long IN list would hit the bind-parameter limit.
        sql`${eventReports.id} = any(string_to_array(${open.map((row) => row.id).join(',')}, ',')::uuid[])`,
        eq(eventReports.status, 'OPEN'),
      ),
    )
    .returning({ id: eventReports.id, reason: eventReports.reason });
  if (updated.length !== open.length) {
    // Locked rows cannot change under us; fail loudly rather than audit a different set than was written.
    throw new Error('Report update changed a different set of rows than were locked');
  }

  const entries = updated.map((row) => ({
    adminId,
    action: decision.status === 'RESOLVED' ? 'report_resolved' : 'report_dismissed',
    targetType: 'report',
    targetId: row.id,
    details: { eventId, reason: row.reason, resolution, note },
  }));
  // Same transaction, in chunks: one row per report, however many the event has.
  for (let i = 0; i < entries.length; i += AUDIT_CHUNK_SIZE) {
    await logAdminActions(tx, entries.slice(i, i + AUDIT_CHUNK_SIZE));
  }

  return { eventId, changedIds: updated.map((row) => row.id) };
}

export async function reviewReport(
  reportId: string,
  adminId: string,
  input: ReviewReportBody,
): Promise<AdminReportView> {
  await reviewReports(adminId, { kind: 'single', reportId }, input);
  const { views } = await selectReportViews(eq(eventReports.id, reportId), 1);
  const view = views[0];
  if (!view) throw new NotFoundError('Report not found');
  return view;
}

export async function resolveReports(
  adminId: string,
  input: BulkResolveBody,
): Promise<BulkReviewReportsResult> {
  // The schema enforces this too; kept here so a caller that skips validation can't close everything.
  if (!input.reportIds && !input.filedAtOrBefore) {
    throw new ValidationError('Send reportIds or filedAtOrBefore', { field: 'filedAtOrBefore' });
  }
  const { changedIds } = await reviewReports(
    adminId,
    {
      kind: 'bulk',
      eventId: input.eventId,
      reportIds: input.reportIds,
      filedAtOrBefore: input.filedAtOrBefore,
    },
    input,
  );
  return { resolvedCount: changedIds.length, reportIds: changedIds };
}
