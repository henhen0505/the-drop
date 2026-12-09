import { boolean, check, integer, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

/**
 * Per-account login throttling (architecture/design-login-throttling.md, rev 4). Neither table has
 * a foreign key to users, on purpose: they are written only by single autocommit statements on the
 * pool (modules/auth/login-throttle-store.ts), never inside a transaction that holds the session
 * lock, and a key can exist for an email that has no account.
 */

/**
 * One row per bucket. `key_hash` is a hex HMAC of the normalised email (account bucket) or of a
 * device cookie's nonce (device bucket); no email reaches the table. Only device buckets lock.
 */
export const loginThrottle = pgTable(
  'login_throttle',
  {
    keyHash: text('key_hash').primaryKey(),
    isDevice: boolean('is_device').notNull(),
    failures: integer('failures').notNull(),
    lastFailureAt: timestamp('last_failure_at', { withTimezone: true }).notNull(),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }),
    lockedAt: timestamp('locked_at', { withTimezone: true }),
  },
  (table) => [
    check('login_throttle_key_hash_hex', sql`${table.keyHash} ~ '^[0-9a-f]{64}$'`),
    check('login_throttle_failures_nonneg', sql`${table.failures} >= 0`),
    check('login_throttle_lock_device_only', sql`${table.lockedAt} IS NULL OR ${table.isDevice}`),
  ],
);

/**
 * The two most recent device-trust grants made without a password (a /refresh mint, and later
 * sign-in codes and admin links). Two timestamps make a true rolling "2 per 24 h": a grant is
 * allowed when `older_at` is NULL or more than 24 h old.
 */
export const deviceTrustGrants = pgTable(
  'device_trust_grants',
  {
    userId: uuid('user_id').primaryKey(),
    olderAt: timestamp('older_at', { withTimezone: true }),
    newerAt: timestamp('newer_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    check(
      'device_trust_grants_order',
      sql`${table.olderAt} IS NULL OR ${table.olderAt} <= ${table.newerAt}`,
    ),
  ],
);
