import { sql } from 'drizzle-orm';
import type { DbTx } from '../../dedup/types';
import { ServiceUnavailableError } from '../../utils/errors';
import { isLockTimeout } from '../../utils/pg-error';

// Class half of the two-int advisory key space (objsubid 2), so it can't collide with the dedup
// lock's bigint key 7_331_001.
const SESSION_LOCK_CLASS = 7_331_002;

/**
 * Session lock S: one transaction-scoped advisory lock per user, taken before touching that user's
 * refresh tokens or credentials. It serializes rotation, logout, revoke-all, session issue (login,
 * register, Google) and password reset, so none of them can miss a row another one has written but
 * not yet committed. Released automatically at transaction end.
 *
 * Lock-order invariants:
 *   (a) A transaction takes at most one session-lock key. Taking the same key again is a no-op.
 *   (c) S is the first lock any transaction takes. Only plain reads may come before it: no FOR ...
 *       clause and no writes (so no foreign-key check either). S therefore comes before any
 *       refresh_tokens or password_reset_tokens row lock.
 *   (d) Inside a transaction that holds S, every query goes through that `tx`, never through `db`
 *       or the pool. The one exception is a call made after the transaction has committed.
 *   (b) is retired. It limited S-holders to a KEY SHARE lock on users, because under the old (c) a
 *       transaction could wait on S while holding a users lock. Under (c) nothing waits on S while
 *       holding a lock, so S adds no cycle. After S, each table's own protocol applies, for example
 *       the users FOR SHARE and dedup-lock order in submission.service.ts.
 *
 * Why S can't sit in a wait cycle: under (c) a transaction waiting on S holds no row lock and no
 * advisory lock. At most it holds AccessShare table locks from its plain reads, and only DDL
 * conflicts with those. So no S-holder can ever wait on an S-waiter.
 *
 * What (d) closes is a cycle through the connection pool, which the argument above doesn't cover.
 * Every S-waiter holds a pool connection (max 10 by default). If code holding S ran a query on `db`
 * it would wait for a free connection, and those are all held by S-waiters waiting on it. Postgres
 * can't see that cycle and the pool's acquire has no timeout, so the API would hang.
 */
export async function acquireUserSessionLock(tx: DbTx, userId: string): Promise<void> {
  try {
    await tx.execute(
      sql`select pg_advisory_xact_lock(${SESSION_LOCK_CLASS}::int, hashtext(${userId}::uuid::text))`,
    );
  } catch (err) {
    // lock_timeout (set by the DB-timeouts work) cancelling the wait: retryable, not a 500.
    if (isLockTimeout(err)) {
      throw new ServiceUnavailableError();
    }
    throw err;
  }
}
