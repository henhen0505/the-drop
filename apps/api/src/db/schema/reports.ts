import { eq, isNotNull, sql } from 'drizzle-orm';
import {
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { reportReasonEnum, reportResolutionEnum, reportStatusEnum } from './enums';
import { events } from './events';
import { users } from './users';

/**
 * A user's report of an inaccurate or spam event listing (architecture/design-roles-catalog-moderation.md,
 * F3.4). One OPEN report per user per event.
 *
 * event_id is NO ACTION on purpose, like incoming_events.matched_event_id: merge repoints these rows
 * and admin delete refuses a referenced draft, so a path that forgets to move them fails loudly
 * instead of losing reports.
 */
export const eventReports = pgTable(
  'event_reports',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id),
    reporterId: uuid('reporter_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    reason: reportReasonEnum('reason').notNull(),
    details: text('details'),
    duplicateOfEventId: uuid('duplicate_of_event_id').references(() => events.id, {
      onDelete: 'set null',
    }),
    // {title, startsAt, status, venueId, venueName, updatedAt} at report time.
    eventSnapshot: jsonb('event_snapshot').notNull(),
    status: reportStatusEnum('status').notNull().default('OPEN'),
    resolution: reportResolutionEnum('resolution'),
    resolutionNote: text('resolution_note'), // admin-only
    reviewedBy: uuid('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'chk_event_reports_state',
      sql`(${table.status} = 'OPEN' AND ${table.resolution} IS NULL AND ${table.reviewedAt} IS NULL)
        OR (${table.status} = 'RESOLVED' AND ${table.resolution} IS NOT NULL AND ${table.reviewedAt} IS NOT NULL)
        OR (${table.status} = 'DISMISSED' AND ${table.resolution} IS NULL AND ${table.reviewedAt} IS NOT NULL)`,
    ),
    check(
      'chk_event_reports_other',
      sql`${table.reason} <> 'OTHER' OR ${table.details} IS NOT NULL`,
    ),
    check(
      'chk_event_reports_duplicate',
      sql`${table.duplicateOfEventId} IS NULL
        OR (${table.reason} = 'DUPLICATE' AND ${table.duplicateOfEventId} <> ${table.eventId})`,
    ),
    uniqueIndex('uq_event_reports_open_per_reporter')
      .on(table.eventId, table.reporterId)
      .where(eq(table.status, sql`'OPEN'`)),
    index('idx_event_reports_open')
      .on(table.eventId, table.createdAt)
      .where(eq(table.status, sql`'OPEN'`)),
    index('idx_event_reports_event').on(table.eventId, table.createdAt.desc()),
    index('idx_event_reports_reporter').on(table.reporterId, table.createdAt.desc()),
    index('idx_event_reports_reviewed').on(table.reviewedAt).where(isNotNull(table.reviewedAt)),
    index('idx_event_reports_dup')
      .on(table.duplicateOfEventId)
      .where(isNotNull(table.duplicateOfEventId)),
  ],
);
