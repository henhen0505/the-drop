import { isNull, sql } from 'drizzle-orm';
import {
  boolean,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { notificationTypeEnum } from './enums';
import { users } from './users';

export const notifications = pgTable(
  'notifications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: notificationTypeEnum('type').notNull(),
    title: text('title').notNull(),
    body: text('body'),
    data: jsonb('data'), // e.g. { "eventId": "...", "artistId": "..." }
    readAt: timestamp('read_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_notifications_user').on(table.userId, table.createdAt.desc()),
    index('idx_notifications_unread').on(table.userId).where(isNull(table.readAt)),
    // DB-level backstop to the SELECT-then-INSERT dedup in notification-triggers.ts. One index
    // per type because each type's natural key lives under different `data` keys. The type
    // literal is written inline, not via eq(): eq() binds it as $1, and a CREATE INDEX ... WHERE
    // in a static migration has no parameter to bind, so the migration fails to apply.
    uniqueIndex('idx_notifications_unique_event_tomorrow')
      .on(table.userId, sql`(${table.data} ->> 'eventId')`, sql`(${table.data} ->> 'eventDate')`)
      .where(sql`${table.type} = 'EVENT_TOMORROW'`),
    uniqueIndex('idx_notifications_unique_event_cancelled')
      .on(table.userId, sql`(${table.data} ->> 'eventId')`)
      .where(sql`${table.type} = 'EVENT_CANCELLED'`),
    uniqueIndex('idx_notifications_unique_event_rescheduled')
      .on(table.userId, sql`(${table.data} ->> 'eventId')`)
      .where(sql`${table.type} = 'EVENT_RESCHEDULED'`),
    // No artistId: the app dedupes to one notification per user+event, whichever followed
    // artist triggered it, so two racing scans can pick different artists for the same event.
    uniqueIndex('idx_notifications_unique_artist_new_event')
      .on(table.userId, sql`(${table.data} ->> 'eventId')`)
      .where(sql`${table.type} = 'ARTIST_NEW_EVENT'`),
    uniqueIndex('idx_notifications_unique_submission_approved')
      .on(table.userId, sql`(${table.data} ->> 'submissionId')`)
      .where(sql`${table.type} = 'SUBMISSION_APPROVED'`),
    uniqueIndex('idx_notifications_unique_submission_rejected')
      .on(table.userId, sql`(${table.data} ->> 'submissionId')`)
      .where(sql`${table.type} = 'SUBMISSION_REJECTED'`),
  ],
);

export const notificationPreferences = pgTable('notification_preferences', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  eventTomorrow: boolean('event_tomorrow').notNull().default(true),
  eventCancelled: boolean('event_cancelled').notNull().default(true),
  eventRescheduled: boolean('event_rescheduled').notNull().default(true),
  artistNewEvent: boolean('artist_new_event').notNull().default(true),
  submissionUpdates: boolean('submission_updates').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});
