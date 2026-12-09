import { sql, type SQL } from 'drizzle-orm';
import { db } from '../../db/client';
import { ACCOUNT_PRUNE_MS, DEVICE_PRUNE_MS } from '../../modules/auth/login-throttle';
import { logger } from '../../utils/logger';
import type { JobMessage } from '../poller';

/**
 * Daily prune of the three tables that login throttling and sign-in codes write
 * (architecture/design-login-throttling.md R4.9.2 as amended by R4.16, 5.7). Nothing else deletes
 * from them.
 *
 * Every delete is one statement per batch of PRUNE_BATCH_SIZE rows, repeated while a batch picks a
 * full PRUNE_BATCH_SIZE (R4.16). The loop must not key on rows deleted: a row revived
 * mid-batch is skipped by the re-check, which would make the batch short and let an attacker end each
 * day's run early. `picked` is a plain read, so a revival can't lower it. The age condition appears
 * twice in each statement, on purpose, from one fragment per table: the inner copy picks the batch,
 * and the outer copy is re-checked by Postgres on a row that a concurrent claim just revived. Without
 * the outer copy that row would still match on its key and be deleted, which resets someone's
 * backoff, unlocks a locked device bucket, or lifts the grant budget.
 *
 * Each batch runs in its own short transaction only so that `SET LOCAL statement_timeout` applies to
 * it (R4.3); every statement in it goes through `tx`. The handler never takes the session lock S.
 * `device_enrolments.user_id` references `users` ON DELETE CASCADE (migration 0019). Deleting a child
 * row takes no lock on `users`, so a batch still waits at most on a row that a login or a redemption
 * is updating at that moment. A future account deletion cascades into enrolments a batch may hold, so
 * it must expect 40P01 from this job. A failure throws, and SQS redelivers the job.
 */
export const PRUNE_BATCH_SIZE = 5000;
const BATCH_STATEMENT_TIMEOUT = '60s';

// Account buckets reset after 24 h and are pruned at ACCOUNT_PRUNE_MS; device buckets (which lock at
// 50 failures) are pruned at DEVICE_PRUNE_MS, after every cookie that failed has expired.
const ACCOUNT_PRUNE_S = ACCOUNT_PRUNE_MS / 1000;
const DEVICE_PRUNE_S = DEVICE_PRUNE_MS / 1000;

const throttleStale = sql`last_failure_at < now() - CASE WHEN is_device
    THEN make_interval(secs => ${DEVICE_PRUNE_S}::double precision)
    ELSE make_interval(secs => ${ACCOUNT_PRUNE_S}::double precision) END`;

// Both slots of a grant row are expired once the newer one is: the row is then the same as absent.
const grantsStale = sql`newer_at < now() - interval '24 hours'`;
const enrolmentsStale = sql`expires_at < now() - interval '1 day'`;

function batchStatement(table: string, key: string, stale: SQL): SQL {
  const t = sql.identifier(table);
  const k = sql.identifier(key);
  return sql`
    WITH picked AS MATERIALIZED (
      SELECT ${k} FROM ${t} WHERE ${stale} LIMIT ${PRUNE_BATCH_SIZE}
    ), gone AS (
      DELETE FROM ${t}
      WHERE ${stale}
        AND ${k} = ANY(ARRAY(SELECT ${k} FROM picked))
      RETURNING 1
    )
    SELECT (SELECT count(*) FROM picked)::int AS picked,
           (SELECT count(*) FROM gone)::int AS deleted`;
}

/** The handler runs these; exported for the realdb plan-shape test. */
export const PRUNE_BATCHES: Readonly<Record<'throttle' | 'grants' | 'enrolments', () => SQL>> = {
  throttle: () => batchStatement('login_throttle', 'key_hash', throttleStale),
  grants: () => batchStatement('device_trust_grants', 'user_id', grantsStale),
  enrolments: () => batchStatement('device_enrolments', 'code_hash', enrolmentsStale),
};

interface BatchCounts {
  picked: number;
  deleted: number;
}

async function pruneBatch(statement: SQL): Promise<BatchCounts> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL statement_timeout = ${sql.raw(`'${BATCH_STATEMENT_TIMEOUT}'`)}`);
    const result = await tx.execute<{ picked: unknown; deleted: unknown }>(statement);
    const row = result.rows[0];
    if (!row || !Number.isInteger(row.picked) || !Number.isInteger(row.deleted)) {
      throw new Error('login-throttle-prune: batch returned no integer counts');
    }
    return { picked: row.picked as number, deleted: row.deleted as number };
  });
}

async function pruneAll(batch: () => SQL): Promise<number> {
  let total = 0;
  for (;;) {
    const { picked, deleted } = await pruneBatch(batch());
    total += deleted;
    // R4.16 (C1): stop on a short pick, never on a short delete.
    if (picked < PRUNE_BATCH_SIZE) return total;
  }
}

export async function handleLoginThrottlePrune(_message: JobMessage): Promise<void> {
  const throttle = await pruneAll(PRUNE_BATCHES.throttle);
  const grants = await pruneAll(PRUNE_BATCHES.grants);
  const enrolments = await pruneAll(PRUNE_BATCHES.enrolments);
  logger.info(
    { event: 'login_throttle_prune', outcome: 'done', deleted: { throttle, grants, enrolments } },
    'Login throttle prune job complete',
  );
}
