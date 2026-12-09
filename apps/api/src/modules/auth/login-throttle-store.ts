import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/client';

/**
 * SQL for login throttling (architecture/design-login-throttling.md, rev 4). Every function here is
 * one `db.execute` on the pool, with no executor parameter, so each is one autocommit statement.
 *
 *   T1. A statement holds one row lock, in one table, for its own duration, and waits on nothing
 *       else while it holds it. No caller can wrap a claim and bcrypt in one transaction.
 *   T2. Never call any of these from inside a `db.transaction` callback, in particular one that holds
 *       the session lock S (issueAuthResult, rotation, reset). They take a second pool connection,
 *       and S-waiters hold the rest of the pool: that is the cycle session-lock.ts (d) forbids. Run
 *       them before the S transaction opens or after it has committed.
 *
 * The 5 free failures, the 30 s base, the 60 min cap and the lock at 50 below are the constants in
 * login-throttle.ts, and the real-DB tests tie the two together.
 */

/**
 * Counts one attempt on a bucket before bcrypt runs, which makes check-and-reserve atomic. Returns
 * the failure count after the claim, or null when the bucket is locked or still waiting.
 *
 * The clock is read once, into excluded.last_failure_at (clock_timestamp(), not now(): a transaction
 * must not be able to freeze it). The free phase writes NULL for the wait, not a timestamp, because
 * claims read the clock at different moments and a value written there could reject an earlier
 * claim. `is_device` is fixed at insert, and device buckets never take the 24 h reset. The exponent
 * is clamped so power() can't overflow (22003) at a huge count. A rejected claim locks the row but
 * writes no new version (the Postgres rule for a false DO UPDATE ... WHERE).
 */
export async function claimBucket(keyHash: string, isDevice: boolean): Promise<number | null> {
  const { rows } = await db.execute<{ failures: number }>(sql`
    INSERT INTO login_throttle AS t
      (key_hash, is_device, failures, last_failure_at, next_attempt_at, locked_at)
    VALUES (${keyHash}, ${isDevice}::boolean, 1, clock_timestamp(), NULL, NULL)
    ON CONFLICT (key_hash) DO UPDATE SET
      failures        = CASE WHEN NOT t.is_device
                              AND t.last_failure_at < excluded.last_failure_at - interval '24 hours'
                             THEN 1 ELSE t.failures + 1 END,
      last_failure_at = excluded.last_failure_at,
      next_attempt_at = CASE
          WHEN (NOT t.is_device
                AND t.last_failure_at < excluded.last_failure_at - interval '24 hours')
            OR t.failures + 1 <= 5 THEN NULL
          ELSE excluded.last_failure_at
               + least(interval '30 seconds' * power(2, least(t.failures + 1 - 6, 7)),
                       interval '60 minutes') END,
      locked_at       = CASE WHEN t.is_device AND t.failures + 1 >= 50
                             THEN excluded.last_failure_at END
    WHERE t.locked_at IS NULL
      AND (t.next_attempt_at IS NULL OR t.next_attempt_at <= excluded.last_failure_at)
    RETURNING failures`);
  const row = rows[0];
  return row ? row.failures : null;
}

/** After a rejected claim: whether the bucket is locked, and the wait left. No row means 1 s, not locked. */
export async function readRejection(
  keyHash: string,
): Promise<{ locked: boolean; retryAfterSeconds: number }> {
  const { rows } = await db.execute<{ locked: boolean; retry_after_s: number }>(sql`
    SELECT locked_at IS NOT NULL AS locked,
           greatest(1, ceil(extract(epoch FROM next_attempt_at - clock_timestamp())))::int AS retry_after_s
    FROM login_throttle WHERE key_hash = ${keyHash}`);
  const row = rows[0];
  return row
    ? { locked: row.locked, retryAfterSeconds: row.retry_after_s }
    : { locked: false, retryAfterSeconds: 1 };
}

/**
 * Gives back one claim on an account bucket after a correct password. It commutes with concurrent
 * claims, and clears the wait only once the count is back in the free phase. True when a row changed.
 */
export async function refundAccount(keyHash: string): Promise<boolean> {
  const result = await db.execute(sql`
    UPDATE login_throttle
    SET failures = failures - 1,
        next_attempt_at = CASE WHEN failures - 1 <= 5 THEN NULL ELSE next_attempt_at END
    WHERE key_hash = ${keyHash} AND failures > 0`);
  return (result.rowCount ?? 0) > 0;
}

/**
 * The mint budget for device trust given without a password: at most 2 grants per user in any
 * rolling 24 h. The row holds the two most recent grants, and a new one is allowed when the older
 * is empty or more than 24 h old. The upsert's row lock serialises concurrent grants. It returns a
 * row when granted and none when refused.
 *
 * The statement reads the clock before it waits for the row lock, so a statement that started first
 * can win the lock second. `greatest` keeps newer_at from moving backwards, which the table's
 * older_at <= newer_at CHECK would otherwise refuse (23514) under a burst.
 *
 * The builder is executed through `tx` only by createEnrolment (device-enrolment.service.ts), whose
 * transaction takes no session lock S, so the grant rolls back with the code it pays for. Every
 * other caller goes through spendDeviceTrustGrant below, on the pool.
 */
export function deviceTrustGrantSql(userId: string): SQL {
  return sql`
    INSERT INTO device_trust_grants AS g (user_id, older_at, newer_at)
    VALUES (${userId}::uuid, NULL, clock_timestamp())
    ON CONFLICT (user_id) DO UPDATE SET
      older_at = g.newer_at,
      newer_at = greatest(g.newer_at, excluded.newer_at)
    WHERE g.older_at IS NULL OR g.older_at <= excluded.newer_at - interval '24 hours'
    RETURNING 1`;
}

/** Spends one grant of the mint budget in its own autocommit statement. True = granted. */
export async function spendDeviceTrustGrant(userId: string): Promise<boolean> {
  const { rows } = await db.execute(deviceTrustGrantSql(userId));
  return rows.length > 0;
}
