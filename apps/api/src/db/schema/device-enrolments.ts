import { check, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { users } from './users';

/**
 * Sign-in codes and admin sign-in links (architecture/design-login-throttling.md, R4.14). One row
 * per code. `code_hash` is a hex HMAC of the code, so a dump alone doesn't give the code.
 * `password_digest` is the SHA-256 of the account's password hash at creation, computed by Postgres
 * in the same statement that inserts the row: redemption matches it against the hash it reads, so a
 * code can only mint a cookie bound to the hash it was created under, and a password reset voids it
 * whatever the commit order. Rows are written by createEnrolment and redeemed by one UPDATE
 * (modules/auth/device-enrolment.service.ts). Neither takes the session lock S.
 */
export const deviceEnrolments = pgTable(
  'device_enrolments',
  {
    codeHash: text('code_hash').primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    issuedBy: text('issued_by').notNull(),
    passwordDigest: text('password_digest').notNull(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
  },
  (table) => [
    check('device_enrolments_code_hash_hex', sql`${table.codeHash} ~ '^[0-9a-f]{64}$'`),
    check('device_enrolments_password_digest_hex', sql`${table.passwordDigest} ~ '^[0-9a-f]{64}$'`),
    check('device_enrolments_issued_by', sql`${table.issuedBy} IN ('self', 'admin')`),
  ],
);
