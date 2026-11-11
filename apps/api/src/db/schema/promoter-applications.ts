import { eq, isNotNull, sql } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { promoterApplicationStatusEnum } from './enums';
import { users } from './users';

/**
 * A user's request to become a promoter. At most one PENDING row per user; a reviewed row always
 * has reviewed_at set (architecture/design-roles-catalog-moderation.md, F1.4).
 */
export const promoterApplications = pgTable(
  'promoter_applications',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    organizationName: text('organization_name').notNull(),
    websiteUrl: text('website_url'),
    socialUrl: text('social_url'),
    message: text('message'),
    status: promoterApplicationStatusEnum('status').notNull().default('PENDING'),
    reviewedBy: uuid('reviewed_by').references(() => users.id, { onDelete: 'set null' }),
    reviewedAt: timestamp('reviewed_at', { withTimezone: true }),
    reviewNotes: text('review_notes'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check(
      'chk_promoter_applications_link',
      sql`${table.websiteUrl} IS NOT NULL OR ${table.socialUrl} IS NOT NULL`,
    ),
    check(
      'chk_promoter_applications_review',
      sql`(${table.status} = 'PENDING') = (${table.reviewedAt} IS NULL)`,
    ),
    uniqueIndex('uq_promoter_applications_pending')
      .on(table.userId)
      .where(eq(table.status, sql`'PENDING'`)),
    index('idx_promoter_applications_queue').on(table.status, table.createdAt, table.id),
    index('idx_promoter_applications_user').on(table.userId, table.createdAt.desc()),
    index('idx_promoter_applications_reviewed')
      .on(table.reviewedAt)
      .where(isNotNull(table.reviewedAt)),
  ],
);
