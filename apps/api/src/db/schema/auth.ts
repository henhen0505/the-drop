import { check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './users';

/** Why a refresh token was revoked. Only ROTATED gets the reuse grace window. */
export const REFRESH_REVOKE_REASONS = [
  'ROTATED',
  'LOGOUT',
  'REUSE_DETECTED',
  'PASSWORD_RESET',
] as const;
export type RefreshRevokeReason = (typeof REFRESH_REVOKE_REASONS)[number];

/**
 * Refresh token storage for JWT auth (architecture/decisions.md #3).
 * Tokens are hashed (SHA-256) before storage; the raw refresh token
 * never touches the database.
 */
export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(), // SHA-256 of the refresh token
    // One login starts a family; each rotation's successor inherits it, so logout can end the whole chain.
    familyId: uuid('family_id').notNull().defaultRandom(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    // NULL for rows revoked before this column existed; they get no reuse grace.
    revokedReason: text('revoked_reason').$type<RefreshRevokeReason>(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_refresh_tokens_user').on(table.userId),
    index('idx_refresh_tokens_expires').on(table.expiresAt),
    index('idx_refresh_tokens_family').on(table.familyId),
    check(
      'refresh_tokens_revoked_reason_check',
      sql`${table.revokedReason} IS NULL OR ${table.revokedReason} IN ('ROTATED','LOGOUT','REUSE_DETECTED','PASSWORD_RESET')`,
    ),
  ],
);

/**
 * Password reset tokens. Only the SHA-256 hash of the raw token is
 * stored, mirroring refreshTokens above. A token is single-use: consumed
 * by setting usedAt once resetPassword succeeds.
 */
export const passwordResetTokens = pgTable(
  'password_reset_tokens',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull().unique(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [index('idx_password_reset_tokens_user').on(table.userId)],
);
