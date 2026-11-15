import { and, count, desc, eq, gte, sql, type SQL } from 'drizzle-orm';
import type { EventStatus, MyReportView as MyReportViewWire, ReportStatus } from '@the-drop/types';
import { db } from '../../db/client';
import { events } from '../../db/schema/events';
import { eventReports } from '../../db/schema/reports';
import { venues } from '../../db/schema/venues';
import {
  ConflictError,
  NotFoundError,
  RateLimitedError,
  UnauthorizedError,
  ValidationError,
} from '../../utils/errors';
import { logger } from '../../utils/logger';
import { decodeTimestampIdCursor, encodeCursor, parseLimit } from '../../utils/pagination';
import {
  isDeadlockDetected,
  isForeignKeyViolation,
  isUniqueViolation,
  pgErrorConstraint,
} from '../../utils/pg-error';
import type { CreateReportBody, MyReportsQuery } from './report.validation';

// Abuse caps, like MAX_PENDING_SUBMISSIONS_PER_USER. Both are soft under concurrency.
export const MAX_OPEN_REPORTS_PER_USER = 10;
export const MAX_REPORTS_PER_DAY = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

const OPEN_REPORT_UNIQUE = 'uq_event_reports_open_per_reporter';
const EVENT_FK = 'event_reports_event_id_events_id_fk';
const DUPLICATE_FK = 'event_reports_duplicate_of_event_id_events_id_fk';
const REPORTER_FK = 'event_reports_reporter_id_users_id_fk';

const EVENT_NOT_FOUND = 'Event not found';
const ALREADY_REPORTED = 'You already have an open report on this listing';

type ReportRow = typeof eventReports.$inferSelect;
/** The columns a reporter's view needs; a full row is assignable. */
type MyReportColumns = Pick<
  ReportRow,
  | 'id'
  | 'eventId'
  | 'reason'
  | 'details'
  | 'duplicateOfEventId'
  | 'eventSnapshot'
  | 'status'
  | 'resolution'
  | 'createdAt'
  | 'reviewedAt'
>;

/** MyReportView as the service returns it: timestamps are Dates until they are serialized. */
export type MyReportView = Omit<MyReportViewWire, 'createdAt' | 'reviewedAt'> & {
  createdAt: Date;
  reviewedAt: Date | null;
};

export interface MyReportsResult {
  data: MyReportView[];
  cursor: string | null;
}

/** What the reporter sees: the title as it was when they reported, and a slug only while the link would work. */
function toMyReportView(
  report: MyReportColumns,
  live: { slug: string; status: EventStatus; title: string },
): MyReportView {
  const snapshotTitle = (report.eventSnapshot as { title?: unknown } | null)?.title;
  let title: string;
  if (typeof snapshotTitle === 'string') {
    title = snapshotTitle;
  } else {
    logger.warn({ reportId: report.id }, 'report: snapshot has no title, using the live title');
    title = live.title;
  }
  return {
    id: report.id,
    eventId: report.eventId,
    event: { id: report.eventId, title, slug: live.status === 'DRAFT' ? null : live.slug },
    reason: report.reason,
    details: report.details,
    duplicateOfEventId: report.duplicateOfEventId,
    status: report.status,
    resolution: report.resolution,
    createdAt: report.createdAt,
    reviewedAt: report.reviewedAt,
  };
}

function invalidDuplicateTarget(): ValidationError {
  return new ValidationError('duplicateOfEventId does not match a listing', {
    field: 'duplicateOfEventId',
  });
}

/**
 * Mapped errors have already rolled the transaction back, so this runs outside it.
 * - 23505 on the one-open-report index: the race backstop for the pre-check; the winner's id is looked up
 *   again so the client gets the same `details.reportId` either way.
 * - 23503, by constraint name: a merge deleted an event between our read and the insert (the insert's FK
 *   check waited on the merge's row lock, then found the row gone). The reported event is a 404; the
 *   duplicate target gets the pre-check's 400; the reporter's own row (account deleted, token still
 *   live) is a 401. Any other FK violation is not ours to remap.
 * - 40P01: deadlock victim against a merge (this insert holds the reporter's unique-index slot on the kept
 *   event and waits on the merged event's lock; the merge repoints this reporter's report onto that slot).
 */
async function mapCreateError(err: unknown, userId: string, eventId: string): Promise<unknown> {
  if (isUniqueViolation(err) && pgErrorConstraint(err) === OPEN_REPORT_UNIQUE) {
    const [winner] = await db
      .select({ id: eventReports.id })
      .from(eventReports)
      .where(
        and(
          eq(eventReports.eventId, eventId),
          eq(eventReports.reporterId, userId),
          eq(eventReports.status, 'OPEN'),
        ),
      )
      .limit(1);
    return new ConflictError(ALREADY_REPORTED, winner ? { reportId: winner.id } : undefined);
  }
  if (isForeignKeyViolation(err)) {
    const constraint = pgErrorConstraint(err);
    if (constraint === EVENT_FK) return new NotFoundError(EVENT_NOT_FOUND);
    if (constraint === DUPLICATE_FK) return invalidDuplicateTarget();
    if (constraint === REPORTER_FK) return new UnauthorizedError('Account no longer exists');
  }
  if (isDeadlockDetected(err)) {
    return new ConflictError('Another change was in progress; retry');
  }
  return err;
}

export async function createReport(
  userId: string,
  eventId: string,
  input: CreateReportBody,
): Promise<MyReportView> {
  try {
    return await insertReport(userId, eventId, input);
  } catch (err) {
    throw await mapCreateError(err, userId, eventId);
  }
}

async function insertReport(
  userId: string,
  eventId: string,
  input: CreateReportBody,
): Promise<MyReportView> {
  return db.transaction(async (tx) => {
    const [event] = await tx
      .select({
        id: events.id,
        title: events.title,
        slug: events.slug,
        startsAt: events.startsAt,
        status: events.status,
        venueId: events.venueId,
        venueName: venues.name,
        updatedAt: events.updatedAt,
      })
      .from(events)
      .leftJoin(venues, eq(venues.id, events.venueId))
      .where(eq(events.id, eventId))
      .limit(1);
    // Same answer as the public detail page: a DRAFT does not exist as far as a reporter can tell.
    if (!event || event.status === 'DRAFT') {
      throw new NotFoundError(EVENT_NOT_FOUND);
    }

    // A missing target and a DRAFT target get one message, so a DRAFT's existence is never confirmed.
    const duplicateOfEventId = input.duplicateOfEventId ?? null;
    if (duplicateOfEventId !== null) {
      const invalid = invalidDuplicateTarget();
      if (duplicateOfEventId === eventId) throw invalid;
      const [target] = await tx
        .select({ id: events.id, status: events.status })
        .from(events)
        .where(eq(events.id, duplicateOfEventId))
        .limit(1);
      if (!target || target.status === 'DRAFT') throw invalid;
    }

    const [open] = await tx
      .select({ open: count() })
      .from(eventReports)
      .where(and(eq(eventReports.reporterId, userId), eq(eventReports.status, 'OPEN')));
    if ((open?.open ?? 0) >= MAX_OPEN_REPORTS_PER_USER) {
      logger.info({ userId }, 'report: open-report cap reached');
      throw new ConflictError(
        'You have too many reports awaiting review. Please wait for some to be reviewed.',
      );
    }

    const cutoff = new Date(Date.now() - DAY_MS);
    const [recent] = await tx
      .select({ recent: count() })
      .from(eventReports)
      .where(and(eq(eventReports.reporterId, userId), gte(eventReports.createdAt, cutoff)));
    if ((recent?.recent ?? 0) >= MAX_REPORTS_PER_DAY) {
      logger.info({ userId }, 'report: daily cap reached');
      throw new RateLimitedError('You have submitted too many reports today. Try again tomorrow.');
    }

    const [existing] = await tx
      .select({ id: eventReports.id })
      .from(eventReports)
      .where(
        and(
          eq(eventReports.eventId, eventId),
          eq(eventReports.reporterId, userId),
          eq(eventReports.status, 'OPEN'),
        ),
      )
      .limit(1);
    if (existing) {
      throw new ConflictError(ALREADY_REPORTED, { reportId: existing.id });
    }

    const [row] = await tx
      .insert(eventReports)
      .values({
        eventId,
        reporterId: userId,
        reason: input.reason,
        // User text, stored as given (already trimmed by validation); only ever bound as a parameter.
        details: input.details === undefined || input.details === '' ? null : input.details,
        duplicateOfEventId,
        eventSnapshot: {
          title: event.title,
          startsAt: event.startsAt.toISOString(),
          status: event.status,
          venueId: event.venueId,
          venueName: event.venueName,
          updatedAt: event.updatedAt.toISOString(),
        },
      })
      .returning();
    if (!row) {
      throw new Error('Failed to create report');
    }

    return toMyReportView(row, { slug: event.slug, status: event.status, title: event.title });
  });
}

export async function listMyReports(
  userId: string,
  opts: Pick<MyReportsQuery, 'eventId' | 'status' | 'limit' | 'cursor'>,
): Promise<MyReportsResult> {
  const limit = parseLimit(opts.limit);
  const cursorData = opts.cursor ? decodeTimestampIdCursor(opts.cursor, 'createdAt') : undefined;

  const conditions: SQL[] = [eq(eventReports.reporterId, userId)];
  if (opts.eventId) conditions.push(eq(eventReports.eventId, opts.eventId));
  if (opts.status) conditions.push(eq(eventReports.status, opts.status satisfies ReportStatus));
  if (cursorData) {
    conditions.push(
      sql`(${eventReports.createdAt}, ${eventReports.id}) < (${cursorData.at}::timestamptz, ${cursorData.id}::uuid)`,
    );
  }

  const rows = await db
    .select({
      // Explicit columns: resolution_note and reviewed_by are admin-only and never leave the database
      // on this path. toMyReportView stays the second guard.
      report: {
        id: eventReports.id,
        eventId: eventReports.eventId,
        reason: eventReports.reason,
        details: eventReports.details,
        duplicateOfEventId: eventReports.duplicateOfEventId,
        eventSnapshot: eventReports.eventSnapshot,
        status: eventReports.status,
        resolution: eventReports.resolution,
        createdAt: eventReports.createdAt,
        reviewedAt: eventReports.reviewedAt,
      },
      liveSlug: events.slug,
      liveStatus: events.status,
      liveTitle: events.title,
    })
    .from(eventReports)
    .innerJoin(events, eq(events.id, eventReports.eventId))
    .where(and(...conditions))
    .orderBy(desc(eventReports.createdAt), desc(eventReports.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const cursor =
    hasMore && last
      ? encodeCursor({ createdAt: last.report.createdAt.toISOString(), id: last.report.id })
      : null;

  return {
    data: page.map((row) =>
      toMyReportView(row.report, {
        slug: row.liveSlug,
        status: row.liveStatus,
        title: row.liveTitle,
      }),
    ),
    cursor,
  };
}
