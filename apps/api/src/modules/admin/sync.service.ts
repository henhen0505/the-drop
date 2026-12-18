import { DrizzleQueryError, and, eq } from 'drizzle-orm';
import { db } from '../../db/client';
import { syncStatus } from '../../db/schema/admin';
import { incomingEvents } from '../../db/schema/event-sources';
import { fetchAllEvents } from '../../integrations/ticketmaster';
import { JsonTooDeepError, sanitizeJson, sanitizeText } from '../../integrations/sanitize';
import { drainPending, newDrainTally } from '../../dedup/processor';
import { takeGeoCounters } from '../../dedup/venue-matcher';
import { logger } from '../../utils/logger';
import { isPoolTimeout, pgErrorCode } from '../../utils/pg-error';

// Iterating a fixed list of states (instead of one nationwide query) works around Discovery v2's
// page * size < 1000 truncation ceiling per query. Easy to extend as coverage grows.
export const TM_TARGET_STATES = [
  'NY',
  'CA',
  'NV',
  'CO',
  'FL',
  'IL',
  'TX',
  'PA',
  'MA',
  'AZ',
] as const;

const SYNC_WINDOW_DAYS = 30;
const BATCH_SIZE = 50;
const MAX_REJECTION_WARNINGS = 20;
const MAX_LOGGED_ID_LENGTH = 100;

export interface SyncResult {
  eventsStaged: number;
  eventsProcessed: number;
  eventsFailed: number;
  eventsSkipped: number;
  /** Staged records the drain left PENDING after a lock conflict or timeout; a later run retries them. */
  eventsDeferred: number;
  /** Records the staging step refused as bad data (see recordRejection) and skipped. */
  eventsRejected: number;
  /** Staged records whose stored copy differs from what Ticketmaster sent (NUL or lone surrogate fixed). */
  eventsSanitized: number;
}

// The select-then-insert guard below has a TOCTOU race under concurrent sync triggers (no lock
// on this endpoint): two overlapping runs could both miss the same pending row and double-stage
// it. Accepted for MVP -- the dedup pipeline's external-ID fast path (processor.ts) converges
// duplicate PENDING rows for the same externalId onto one canonical event, so the race produces
// redundant processing, not duplicate events.
async function stageEvent(
  externalId: string | undefined,
  rawData: unknown,
): Promise<'staged' | 'skipped'> {
  if (externalId) {
    const [existingPending] = await db
      .select({ id: incomingEvents.id })
      .from(incomingEvents)
      .where(
        and(
          eq(incomingEvents.sourceType, 'TICKETMASTER'),
          eq(incomingEvents.externalId, externalId),
          eq(incomingEvents.status, 'PENDING'),
        ),
      )
      .limit(1);
    if (existingPending) return 'skipped';
  }

  await db.insert(incomingEvents).values({
    sourceType: 'TICKETMASTER',
    externalId: externalId ?? null,
    rawData,
    status: 'PENDING',
  });
  return 'staged';
}

async function recordSuccess(eventsSynced: number, note: string | null): Promise<void> {
  await db
    .insert(syncStatus)
    .values({
      sourceType: 'TICKETMASTER',
      lastSuccessAt: new Date(),
      eventsSynced,
      lastError: note,
    })
    .onConflictDoUpdate({
      target: syncStatus.sourceType,
      set: { lastSuccessAt: new Date(), eventsSynced, lastError: note, updatedAt: new Date() },
    });
}

async function recordFailure(message: string): Promise<void> {
  await db
    .insert(syncStatus)
    .values({ sourceType: 'TICKETMASTER', lastFailureAt: new Date(), lastError: message })
    .onConflictDoUpdate({
      target: syncStatus.sourceType,
      set: { lastFailureAt: new Date(), lastError: message, updatedAt: new Date() },
    });
}

/**
 * Why a staging error means "this record is bad" rather than "the run is broken", as a short
 * reason string, or undefined when the error must abort the run. Record-bad: our own depth cap,
 * SQLSTATE class 22 (data exception: a type's input function refused one value) and 54000/54001
 * (program limit exceeded). Everything else aborts: no SQLSTATE (connection down, pool timeout),
 * classes 08, 40, 53, 57, 58, XX, and 23 or 42 (the schema or code changed under us).
 */
function recordRejection(err: unknown): string | undefined {
  if (err instanceof JsonTooDeepError) return 'too-deep';
  const code = pgErrorCode(err);
  if (code && (code.startsWith('22') || code === '54000' || code === '54001')) return code;
  return undefined;
}

/**
 * The text stored in sync_status.last_error for a failed run. A database error's own message
 * embeds the bound parameters, i.e. the whole Ticketmaster record, and that column is shown in
 * the admin UI, so database errors are reduced to their code.
 */
function failureMessage(err: unknown): string {
  const sqlState = pgErrorCode(err);
  if (sqlState) return `Database error (${sqlState}) during Ticketmaster sync`;
  if (isPoolTimeout(err)) return 'Database pool timeout during Ticketmaster sync';
  if (err instanceof DrizzleQueryError) {
    const causeCode = (err.cause as { code?: unknown } | undefined)?.code;
    if (typeof causeCode === 'string' && /^[A-Z0-9_]{1,32}$/.test(causeCode)) {
      return `Database error (${causeCode}) during Ticketmaster sync`;
    }
    return 'Database error during Ticketmaster sync';
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Pulls Ticketmaster's Music listings for the next 30 days across the target states, stages each
 * as a PENDING incoming_events row, then drains the dedup pipeline until nothing is left to try
 * (drainPending: a record that hits a lock conflict or timeout is deferred to a later run, and a
 * streak of deferrals stops the drain).
 * The sync_status row is upserted regardless of outcome; a failure is re-thrown after that write so
 * the caller's own error handling still sees it.
 *
 * Each record is sanitized and staged on its own: a record the data layer refuses (recordRejection)
 * is counted in eventsRejected and skipped, so one poison record cannot block the drain. Any other
 * error aborts the run. If every fetched record is rejected the run fails, since that points at a
 * systematic fault rather than bad records. A run that rejects some records still succeeds, with a
 * payload-free note in last_error.
 */
export async function syncTicketmaster(): Promise<SyncResult> {
  const result: SyncResult = {
    eventsStaged: 0,
    eventsProcessed: 0,
    eventsFailed: 0,
    eventsSkipped: 0,
    eventsDeferred: 0,
    eventsRejected: 0,
    eventsSanitized: 0,
  };
  // A Map, not an object: integer-like reasons such as '22021' would otherwise sort ahead of 'too-deep'.
  const rejectedByReason = new Map<string, number>();
  let warningsLogged = 0;

  const reject = (reason: string, rawId: unknown, stateCode: string): void => {
    result.eventsRejected++;
    rejectedByReason.set(reason, (rejectedByReason.get(reason) ?? 0) + 1);
    if (warningsLogged < MAX_REJECTION_WARNINGS) {
      warningsLogged++;
      const externalId =
        typeof rawId === 'string' ? sanitizeText(rawId.slice(0, MAX_LOGGED_ID_LENGTH)) : undefined;
      logger.warn({ externalId, stateCode, reason }, 'Ticketmaster record rejected at staging');
    }
  };

  const drain = newDrainTally();
  takeGeoCounters(); // discard anything left over from a previous run

  try {
    const now = new Date();
    const endDate = new Date(now.getTime() + SYNC_WINDOW_DAYS * 24 * 60 * 60 * 1000);
    const startDateTime = now.toISOString();
    const endDateTime = endDate.toISOString();

    for (const stateCode of TM_TARGET_STATES) {
      const rawEvents: unknown[] = await fetchAllEvents({ stateCode, startDateTime, endDateTime });

      for (const raw of rawEvents) {
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          reject('not-an-object', undefined, stateCode);
          continue;
        }
        try {
          const record = sanitizeJson(raw as { id?: string });
          const outcome = await stageEvent(record.id, record);
          if (outcome === 'staged') {
            result.eventsStaged++;
            if (record !== raw) result.eventsSanitized++;
          } else {
            result.eventsSkipped++;
          }
        } catch (err) {
          const reason = recordRejection(err);
          if (reason === undefined) throw err;
          reject(reason, (raw as { id?: unknown }).id, stateCode);
        }
      }
    }

    const fetched = result.eventsStaged + result.eventsSkipped + result.eventsRejected;
    const reasons = [...rejectedByReason]
      .map(([reason, count]) => `${reason}: ${count}`)
      .join(', ');
    if (fetched > 0 && result.eventsRejected === fetched) {
      throw new Error(`All ${fetched} Ticketmaster records were rejected at staging (${reasons})`);
    }

    try {
      await drainPending(BATCH_SIZE, drain);
    } finally {
      // Also when the drain stops with an error, so the failure log carries what was done.
      result.eventsProcessed = drain.processed;
      result.eventsFailed = drain.failed;
      result.eventsDeferred = drain.deferred;
    }

    // PT-a: the Ticketmaster zone/coordinate field paths are unverified. If tmRecordsMissingGeo is close
    // to the number of Ticketmaster records processed, the paths are wrong (follow-up: confirm against
    // the first live sync); the extractor treats a missing path as null, so nothing else fails.
    // dedupRetries counts repeated attempts: venue-matcher's geo counters count a retried attempt twice.
    logger.info(
      {
        ...takeGeoCounters(),
        ...result,
        dedupRetries: drain.retries,
        rejectedByReason: Object.fromEntries(rejectedByReason),
        deferredByCode: Object.fromEntries(drain.deferredByCode),
      },
      'Ticketmaster sync summary',
    );

    // A deferred row isn't lost, but one deferred on every run would otherwise never show anywhere.
    const noteParts: string[] = [];
    if (result.eventsRejected > 0) {
      noteParts.push(
        `${result.eventsRejected} of ${fetched} records rejected at staging (${reasons})`,
      );
    }
    if (result.eventsDeferred > 0) {
      const codes = [...drain.deferredByCode]
        .map(([code, count]) => `${code}: ${count}`)
        .join(', ');
      noteParts.push(`${result.eventsDeferred} records deferred in the drain (${codes})`);
    }
    const note = noteParts.length > 0 ? `Succeeded; ${noteParts.join('; ')}` : null;
    await recordSuccess(result.eventsStaged, note);
    return result;
  } catch (err) {
    logger.error(
      {
        err,
        ...result,
        dedupRetries: drain.retries,
        rejectedByReason: Object.fromEntries(rejectedByReason),
        deferredByCode: Object.fromEntries(drain.deferredByCode),
      },
      'Ticketmaster sync failed',
    );
    try {
      await recordFailure(failureMessage(err));
    } catch (recordErr) {
      logger.error({ err: recordErr }, 'Could not record the Ticketmaster sync failure');
    }
    throw err;
  }
}

export async function getSyncStatus(): Promise<Array<typeof syncStatus.$inferSelect>> {
  return db.select().from(syncStatus);
}
