import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import type { SourceType } from '@the-drop/types';
import { db } from '../db/client';
import { eventMatchCandidates } from '../db/schema/dedup';
import { eventExternalIds, incomingEvents } from '../db/schema/event-sources';
import { logger } from '../utils/logger';
import { isPoolTimeout, pgErrorCode } from '../utils/pg-error';
import { findCandidates } from './candidate-finder';
import { DEDUP_WEIGHTS, getDedupSettings } from './config';
import { decide } from './decision';
import { extractEvent, validateNormalized } from './extractors';
import { acquireDedupLock } from './lock';
import { createCanonicalEvent, mergeIntoEvent } from './merger';
import { scoreCandidates } from './scorer';
import { resolveVenue } from './venue-matcher';
import type {
  DbTx,
  DecisionReason,
  DedupResult,
  DedupSettings,
  MatchDecision,
  NormalizedEvent,
} from './types';

const SKIPPED = (incomingId: string): DedupResult => ({
  incomingId,
  status: 'SKIPPED',
  decision: null,
  reason: null,
  matchedEventId: null,
  score: null,
});

/** Runs one staged event through the pipeline inside the caller's transaction (no failure marking). */
export async function processInTransaction(
  tx: DbTx,
  incomingId: string,
  settings: DedupSettings,
): Promise<DedupResult> {
  await acquireDedupLock(tx);

  const [row] = await tx
    .select()
    .from(incomingEvents)
    .where(eq(incomingEvents.id, incomingId))
    .limit(1);
  if (!row || row.status !== 'PENDING') return SKIPPED(incomingId);

  const sourceType = row.sourceType as SourceType;
  const normalized = extractEvent(sourceType, row.rawData);
  const problem = validateNormalized(normalized);
  if (problem) throw new Error(`Invalid incoming event: ${problem}`);

  const source = {
    sourceType,
    externalId: row.externalId ?? normalized.externalId,
    rawData: row.rawData,
  };

  const finish = async (
    decision: MatchDecision,
    reason: DecisionReason,
    matchedEventId: string | null,
    score: number | null,
  ): Promise<DedupResult> => {
    await tx
      .update(incomingEvents)
      .set({
        normalizedData: normalized,
        status: 'PROCESSED',
        matchedEventId,
        matchScore: score,
        matchDecision: decision,
        processedAt: new Date(),
        // Clears a deferral note left by an earlier run.
        error: null,
      })
      .where(eq(incomingEvents.id, incomingId));
    return { incomingId, status: 'PROCESSED', decision, reason, matchedEventId, score };
  };

  if (source.externalId) {
    const [known] = await tx
      .select({ eventId: eventExternalIds.eventId })
      .from(eventExternalIds)
      .where(
        and(
          eq(eventExternalIds.sourceType, sourceType),
          eq(eventExternalIds.externalId, source.externalId),
        ),
      )
      .limit(1);
    if (known) {
      const venueId = await resolveVenue(tx, normalized, sourceType);
      await mergeIntoEvent(tx, known.eventId, normalized, source, venueId);
      return finish('AUTO_MERGE', 'EXTERNAL_ID_MATCH', known.eventId, null);
    }

    // A re-sync of a listing that is still awaiting admin review must not queue a second candidate.
    const [queued] = await tx
      .select({ score: eventMatchCandidates.score })
      .from(eventMatchCandidates)
      .innerJoin(incomingEvents, eq(incomingEvents.id, eventMatchCandidates.incomingEventId))
      .where(
        and(
          eq(incomingEvents.sourceType, sourceType),
          eq(incomingEvents.externalId, source.externalId),
          eq(eventMatchCandidates.status, 'PENDING_REVIEW'),
        ),
      )
      .limit(1);
    if (queued) {
      return finish('REVIEW', 'ALREADY_QUEUED', null, queued.score);
    }
  }

  const scored = scoreCandidates(normalized, await findCandidates(tx, normalized));
  const top = scored[0];
  const { decision, reason } = decide(top, sourceType, settings);
  const score = top?.scores.composite ?? null;

  if (decision === 'REVIEW' && top) {
    await tx.insert(eventMatchCandidates).values({
      incomingEventId: incomingId,
      incomingTitle: normalized.title,
      incomingDate: new Date(normalized.startsAt),
      incomingVenueName: normalized.venueName,
      incomingArtists: normalized.artistNames,
      candidateEventId: top.candidate.eventId,
      score: top.scores.composite,
      venueScore: top.scores.venueScore,
      dateScore: top.scores.dateScore,
      titleScore: top.scores.titleScore,
      artistScore: top.scores.artistScore,
      matchDetails: {
        reason,
        weights: DEDUP_WEIGHTS,
        settings,
        incomingSource: sourceType,
        candidateSources: top.candidate.sourceTypes,
      },
    });
    return finish('REVIEW', reason, null, score);
  }

  const venueId = await resolveVenue(tx, normalized, sourceType);
  if (decision === 'AUTO_MERGE' && top) {
    await mergeIntoEvent(tx, top.candidate.eventId, normalized, source, venueId);
    return finish('AUTO_MERGE', reason, top.candidate.eventId, score);
  }

  const eventId = await createCanonicalEvent(tx, normalized, source, venueId);
  return finish('NO_MATCH', reason, eventId, score);
}

async function markFailed(incomingId: string, message: string): Promise<void> {
  try {
    await db
      .update(incomingEvents)
      .set({ status: 'FAILED', error: message, processedAt: new Date() })
      .where(and(eq(incomingEvents.id, incomingId), eq(incomingEvents.status, 'PENDING')));
  } catch (err) {
    logger.error({ err, incomingId }, 'dedup: could not record failure');
  }
}

/**
 * Leaves the row PENDING and notes why, so the drain can try rows that have never been deferred
 * first. The note is a fixed text with the code only: the raw error carries the record.
 */
async function markDeferred(incomingId: string, code: string): Promise<void> {
  try {
    await db
      .update(incomingEvents)
      .set({ error: `Deferred (${code})` })
      .where(and(eq(incomingEvents.id, incomingId), eq(incomingEvents.status, 'PENDING')));
  } catch (err) {
    logger.warn({ err, incomingId }, 'dedup: could not record deferral');
  }
}

// An attempt waits at most this long on each lock wait (lock_timeout applies per wait, so a record
// with several waits can hold the dedup lock for longer). It is shorter than the pool's lock_timeout
// so an interactive request queued behind a stalled drain record usually gets the dedup lock before
// its own wait runs out. Submission conversion shares processInTransaction and keeps the pool's value.
const DRAIN_LOCK_TIMEOUT = '3s';
const MAX_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = [250, 1_000] as const;
const MAX_JITTER = 0.5;
// Consecutive deferred records within one pass that stop the drain.
const DEFER_BREAKER = 3;

export type TransientKind = 'contention' | 'timeout';

/**
 * Whether a processing error is a condition that may clear on its own rather than a bad record.
 * contention: a lock wait ended (55P03) or this transaction was the deadlock victim (40P01), so
 * trying again in a moment usually works. timeout: a statement ran too long (57014), the pool
 * had no connection, or the server dropped or refused the connection (class 08, 57P01-57P03,
 * 53300); retrying in place would only repeat the wait. Both leave the record to a later run.
 * A connection that is lost without a SQLSTATE is not recognised and the record is failed.
 */
export function transientKind(err: unknown): { kind: TransientKind; code: string } | undefined {
  const code = pgErrorCode(err);
  if (code === '55P03' || code === '40P01') return { kind: 'contention', code };
  if (
    code !== undefined &&
    (code === '57014' ||
      code === '57P01' ||
      code === '57P02' ||
      code === '57P03' ||
      code === '53300' ||
      code.startsWith('08'))
  ) {
    return { kind: 'timeout', code };
  }
  if (isPoolTimeout(err)) return { kind: 'timeout', code: 'pool_timeout' };
  return undefined;
}

function backoff(attempt: number): Promise<void> {
  const base = RETRY_BACKOFF_MS[attempt - 1] ?? RETRY_BACKOFF_MS[RETRY_BACKOFF_MS.length - 1]!;
  const ms = base + Math.floor(Math.random() * base * MAX_JITTER);
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Runs one staged event through normalize -> external-ID fast path -> candidates -> score ->
 * decision, atomically. Each attempt is its own transaction, so a failure rolls back every write.
 *
 * A lock conflict is retried up to MAX_ATTEMPTS times with a short backoff that holds no
 * connection. A conflict that outlasts the retries, or a timeout, DEFERS the record: it stays
 * PENDING with a fixed note and a later run tries it again. Any other error marks the staging row
 * FAILED, which is terminal.
 */
export async function processIncomingEvent(
  incomingId: string,
  settings: DedupSettings = getDedupSettings(),
): Promise<DedupResult> {
  let retries = 0;
  for (let attempt = 1; ; attempt++) {
    // When the connection dies mid-transaction, drizzle's ROLLBACK fails on the dead client and
    // its error replaces the callback's, losing the SQLSTATE. The callback's own error is kept.
    let inner: unknown;
    try {
      const result = await db.transaction(async (tx) => {
        try {
          await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${DRAIN_LOCK_TIMEOUT}'`));
          return await processInTransaction(tx, incomingId, settings);
        } catch (callbackErr) {
          inner = callbackErr;
          throw callbackErr;
        }
      });
      return retries > 0 ? { ...result, retries } : result;
    } catch (err) {
      // Logged and carried as `err` so the logger's error serializer scrubs it.
      const cause = inner ?? err;
      const transient = transientKind(cause);
      if (!transient) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error({ err: cause, incomingId }, 'dedup: processing failed');
        await markFailed(incomingId, message);
        return { ...SKIPPED(incomingId), status: 'FAILED', error: message, retries };
      }
      if (transient.kind === 'contention' && attempt < MAX_ATTEMPTS) {
        retries++;
        logger.warn(
          {
            event: 'dedup',
            outcome: 'retry',
            incomingId,
            code: transient.code,
            attempt,
            err: cause,
          },
          'dedup: lock conflict, retrying',
        );
        await backoff(attempt);
        continue;
      }
      logger.warn(
        {
          event: 'dedup',
          outcome: 'deferred',
          incomingId,
          code: transient.code,
          attempt,
          err: cause,
        },
        'dedup: deferred, will be retried by a later run',
      );
      await markDeferred(incomingId, transient.code);
      return {
        ...SKIPPED(incomingId),
        status: 'DEFERRED',
        error: transient.code,
        deferredBy: cause,
        retries,
      };
    }
  }
}

/** Thrown when the drain gives up because consecutive records were deferred. `cause` is the last raw error. */
export class DedupDrainStoppedError extends Error {
  constructor(cause: unknown) {
    super(
      `Dedup drain stopped: ${DEFER_BREAKER} records in a row were deferred by database lock or timeout errors`,
      { cause },
    );
    this.name = 'DedupDrainStoppedError';
  }
}

export interface DrainTally {
  processed: number;
  failed: number;
  skipped: number;
  deferred: number;
  /** Attempts repeated after a lock conflict, across all records. */
  retries: number;
  /** Deferrals by SQLSTATE (or 'pool_timeout'). */
  deferredByCode: Map<string, number>;
}

export function newDrainTally(): DrainTally {
  return {
    processed: 0,
    failed: 0,
    skipped: 0,
    deferred: 0,
    retries: 0,
    deferredByCode: new Map(),
  };
}

/** The oldest PENDING rows not in `exclude`; `marked` picks rows that carry a deferral note. */
async function pickPending(
  batchSize: number,
  exclude: ReadonlySet<string>,
  marked: boolean,
): Promise<string[]> {
  const rows = await db
    .select({ id: incomingEvents.id })
    .from(incomingEvents)
    .where(
      and(
        eq(incomingEvents.status, 'PENDING'),
        marked ? isNotNull(incomingEvents.error) : isNull(incomingEvents.error),
        // One array parameter however many ids: notInArray binds one parameter per id.
        sql`${incomingEvents.id} <> ALL(${sql.param([...exclude])}::uuid[])`,
      ),
    )
    .orderBy(asc(incomingEvents.createdAt))
    .limit(batchSize);
  return rows.map((row) => row.id);
}

/**
 * Processes PENDING rows until a pick finds none. Rows never deferred go first, then rows already
 * marked as deferred, so a few records that always time out can't keep the drain from reaching new
 * ones. Every row picked joins a run-local exclusion set, so each row is attempted at most once per
 * run, whatever happened to it, and a failed write of its status can't make the loop pick it again.
 * In the first pass, DEFER_BREAKER deferrals in a row mean the database is the problem and not the
 * records: the drain stops with DedupDrainStoppedError. The same streak in the marked pass only ends
 * that pass. `tally` is updated as it goes, so a caller still has the counts when the drain throws.
 */
export async function drainPending(
  batchSize = 50,
  tally: DrainTally = newDrainTally(),
): Promise<DrainTally> {
  const picked = new Set<string>();
  for (const marked of [false, true]) {
    let deferredInARow = 0;
    pass: for (;;) {
      const ids = await pickPending(batchSize, picked, marked);
      if (ids.length === 0) break;
      for (const id of ids) {
        picked.add(id);
        const result = await processIncomingEvent(id);
        tally.retries += result.retries ?? 0;
        if (result.status === 'DEFERRED') {
          tally.deferred++;
          const code = result.error ?? 'unknown';
          tally.deferredByCode.set(code, (tally.deferredByCode.get(code) ?? 0) + 1);
          deferredInARow++;
          if (deferredInARow >= DEFER_BREAKER) {
            // Rows in the marked pass were already deferred by an earlier run, so a streak there
            // is weak evidence about the database. Ending the pass quietly keeps rows stuck for
            // good from failing every run; the deferrals still show in the tally and last_error.
            if (marked) break pass;
            throw new DedupDrainStoppedError(result.deferredBy);
          }
          continue;
        }
        deferredInARow = 0;
        if (result.status === 'PROCESSED') tally.processed++;
        else if (result.status === 'FAILED') tally.failed++;
        else tally.skipped++;
      }
    }
  }
  return tally;
}

export type { NormalizedEvent };
