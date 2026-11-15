import { randomUUID } from 'node:crypto';
import { inArray, like, or } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { artists } from '../../src/db/schema/artists';
import { eventExternalIds, incomingEvents } from '../../src/db/schema/event-sources';
import { eventArtists, events } from '../../src/db/schema/events';
import { eventReports } from '../../src/db/schema/reports';
import { communitySubmissions } from '../../src/db/schema/submissions';
import { users } from '../../src/db/schema/users';
import { venues } from '../../src/db/schema/venues';
import { pgErrorCode, pgErrorConstraint } from '../../src/utils/pg-error';

// Shared fixtures for the report realdb files (reports, reports-merge, reports-delete, report-review,
// report-review-locks). Every row they create carries PREFIX in a name, title, slug, email or external id, and
// cleanupReportRows() deletes by that prefix as well as by tracked id, so a test that dies halfway (or a mutant
// that leaves rows behind) can't leak into the next one.

export const PREFIX = 'realdb-rep-';
export const tagged = (label: string) => `${PREFIX}${label}-${randomUUID()}`;
export const noop = () => undefined;
// dedup/lock.ts keeps this key private; it must match DEDUP_LOCK_KEY there. A single bigint key below
// 2^32 shows in pg_locks as classid 0 (high 32 bits), objid (low 32 bits), objsubid 1.
export const DEDUP_LOCK_KEY = 7_331_001;

const userIds: string[] = [];

export async function makeUser(role: 'USER' | 'PROMOTER' | 'ADMIN' = 'USER'): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(users)
    .values({ email: `${PREFIX}${tag}@example.test`, displayName: `${PREFIX}user-${tag}`, role })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert returned no row');
  userIds.push(row.id);
  return row.id;
}

export async function makeEvent(
  status: 'PUBLISHED' | 'DRAFT' | 'CANCELLED' = 'PUBLISHED',
  startsAt = new Date('2031-03-01T02:00:00Z'),
): Promise<string> {
  const title = tagged('event');
  const [row] = await db
    .insert(events)
    .values({
      title,
      slug: title,
      startsAt,
      status,
      timezone: 'America/New_York',
      primarySource: 'TICKETMASTER',
      confidence: 'TRUSTED_SOURCE',
      fieldProvenance: {},
    })
    .returning({ id: events.id });
  if (!row) throw new Error('event insert returned no row');
  return row.id;
}

/** An artist billed on `eventId`. Locking its row parks a merge at the event_artists insert. */
export async function makeBilledArtist(eventId: string): Promise<string> {
  const name = tagged('artist');
  const [row] = await db.insert(artists).values({ name, slug: name }).returning({ id: artists.id });
  if (!row) throw new Error('artist insert returned no row');
  await db.insert(eventArtists).values({ eventId, artistId: row.id, sortOrder: 0 });
  return row.id;
}

export interface ReportSeed {
  eventId: string;
  reporterId: string;
  reason?: (typeof eventReports.$inferInsert)['reason'];
  details?: string | null;
  duplicateOfEventId?: string | null;
  status?: 'OPEN' | 'RESOLVED' | 'DISMISSED';
  reviewedBy?: string | null;
}

/** A committed report. RESOLVED gets ALREADY_FIXED, and RESOLVED and DISMISSED get a review time. */
export async function seedReport(seed: ReportSeed): Promise<string> {
  const status = seed.status ?? 'OPEN';
  const [row] = await db
    .insert(eventReports)
    .values({
      eventId: seed.eventId,
      reporterId: seed.reporterId,
      reason: seed.reason ?? 'WRONG_VENUE',
      details: seed.details ?? null,
      duplicateOfEventId: seed.duplicateOfEventId ?? null,
      eventSnapshot: { title: 'seeded' },
      status,
      resolution: status === 'RESOLVED' ? 'ALREADY_FIXED' : null,
      reviewedBy: seed.reviewedBy ?? null,
      reviewedAt: status === 'OPEN' ? null : new Date('2031-01-01T00:00:00Z'),
    })
    .returning({ id: eventReports.id });
  if (!row) throw new Error('report insert returned no row');
  return row.id;
}

/** The statement a report insert runs, for raw connections standing in for an in-flight createReport. */
export const insertReportSql =
  'INSERT INTO event_reports (event_id, reporter_id, reason, duplicate_of_event_id, event_snapshot) ' +
  `VALUES ($1, $2, $3, $4, '{"title":"in-flight"}'::jsonb) RETURNING id`;

export interface OpenTx {
  client: PoolClient;
  pid: number;
  commit: () => Promise<void>;
  abandon: () => Promise<void>;
}

/** A raw transaction on its own connection, with a lock_timeout hang guard. */
export async function openTx(): Promise<OpenTx> {
  const client = await pool.connect();
  let done = false;
  const finish = async (statement: 'COMMIT' | 'ROLLBACK') => {
    if (done) return;
    done = true;
    try {
      await client.query(statement);
    } catch (err) {
      await client.query('ROLLBACK').catch(noop);
      throw err;
    } finally {
      client.release(true);
    }
  };
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '8s'"); // hang guard
    const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    return {
      client,
      pid: rows[0]!.pid,
      commit: () => finish('COMMIT'),
      abandon: () => finish('ROLLBACK').catch(noop),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(noop);
    client.release(true);
    throw err;
  }
}

/** Holds a row lock from a raw transaction until commit/abandon. */
export async function holdRowLock(
  table: 'users' | 'events' | 'artists',
  id: string,
  mode: 'UPDATE' | 'NO KEY UPDATE' = 'UPDATE',
): Promise<OpenTx> {
  const tx = await openTx();
  try {
    await tx.client.query(`SELECT id FROM ${table} WHERE id = $1 FOR ${mode}`, [id]);
  } catch (err) {
    await tx.abandon();
    throw err;
  }
  return tx;
}

/** Rejects if the promise has not settled within ms, so a failed test cannot hang on a gate. */
export async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    clearTimeout(timer);
  }
}

/** The rejection reason, or the resolved value wrapped so a test can tell them apart. */
export async function settle<T>(
  promise: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

/** A promise with its rejection pre-handled, so a test that fails early leaves no unhandled rejection. */
export function started<T>(promise: Promise<T>): Promise<T> {
  promise.catch(noop);
  return promise;
}

export interface PollOptions {
  /** Resolve false (never reject) on timeout or error, so a test can race the poll against a call. */
  soft?: boolean;
  /** Set done = true to end a soft poll early once the race is decided. */
  stop?: { done: boolean };
}

/** Polls (bounded at 5 s, no fixed sleeps) until the query returns a count of at least `count`. */
export async function pollCount(
  text: string,
  params: unknown[],
  count: number,
  label: string,
  opts: PollOptions = {},
): Promise<boolean> {
  const deadline = Date.now() + 5000;
  try {
    for (;;) {
      if (opts.stop?.done) return false;
      const { rows } = await pool.query<{ n: number }>(text, params);
      if ((rows[0]?.n ?? 0) >= count) return true;
      if (Date.now() > deadline) throw new Error(`${label}: never reached ${count}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  } catch (err) {
    if (opts.soft) return false;
    throw err;
  }
}

const BLOCKED_SQL =
  'SELECT count(*)::int AS n FROM pg_stat_activity ' +
  'WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0';

/** Waits until at least `count` backends in this database are blocked on a lock. */
export const waitForBlocked = (count: number, opts: PollOptions = {}) =>
  pollCount(BLOCKED_SQL, [], count, 'blocked backends', opts);

/**
 * Which happens first: `call` settles, or `count` backends are blocked. Ends the poll either way, so
 * nothing keeps querying after the test moves on.
 */
export async function settledOrBlocked(
  call: Promise<unknown>,
  count: number,
): Promise<'settled' | 'blocked' | 'neither'> {
  const stop = { done: false };
  try {
    return await Promise.race([
      call.then(
        () => 'settled' as const,
        () => 'settled' as const,
      ),
      waitForBlocked(count, { soft: true, stop }).then((hit) => (hit ? 'blocked' : 'neither')),
    ]);
  } finally {
    stop.done = true;
  }
}

/** Waits until some backend is blocked directly by the backend `pid`. */
export const waitForWaiterOn = (pid: number) =>
  pollCount(
    'SELECT count(*)::int AS n FROM pg_stat_activity ' +
      'WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))',
    [pid],
    1,
    `waiter on backend ${pid}`,
  );

/** The pid of the (single) backend blocked directly by `pid`, once there is one. */
export async function waiterOn(pid: number): Promise<number> {
  await waitForWaiterOn(pid);
  const { rows } = await pool.query<{ pid: number }>(
    'SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))',
    [pid],
  );
  if (rows.length !== 1) throw new Error(`expected one waiter on ${pid}, saw ${rows.length}`);
  return rows[0]!.pid;
}

const ADVISORY_WAITERS_SQL =
  'SELECT count(*)::int AS n FROM pg_locks ' +
  "WHERE locktype = 'advisory' AND NOT granted " +
  'AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) ' +
  'AND classid = 0 AND objid = $1 AND objsubid = 1';

/** How many backends are queued on the dedup lock right now (a one-shot read, not a poll). */
export async function advisoryWaiters(): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(ADVISORY_WAITERS_SQL, [DEDUP_LOCK_KEY]);
  return rows[0]?.n ?? 0;
}

/** Waits until a backend is queued on the dedup lock. */
export const waitForAdvisoryWaiter = () =>
  pollCount(ADVISORY_WAITERS_SQL, [DEDUP_LOCK_KEY], 1, 'advisory lock waiter');

/**
 * Waits until backend `pid` has been waiting on its lock for longer than deadlock_timeout (plus a margin),
 * so its one deadlock check has already run and found no cycle. Postgres checks once per wait, in the
 * backend whose deadlock_timeout expires; a cycle closed after that is detected by the other backend.
 */
export const waitPastDeadlockCheck = (pid: number) =>
  pollCount(
    'SELECT count(*)::int AS n FROM pg_locks WHERE pid = $1 AND NOT granted AND waitstart IS NOT NULL ' +
      "AND clock_timestamp() - waitstart > current_setting('deadlock_timeout')::interval + interval '400 milliseconds'",
    [pid],
    1,
    `backend ${pid} past its deadlock check`,
  );

/** 'ok', or the error's class, SQLSTATE and constraint, so a failed expectation says what went wrong. */
export function outcomeOf(result: { ok: true } | { ok: false; error: unknown }): string {
  if (result.ok) return 'ok';
  const err = result.error as { name?: string; message?: string };
  const code = pgErrorCode(result.error);
  const constraint = pgErrorConstraint(result.error);
  return code ? `${err.name} ${code} ${constraint ?? ''}`.trim() : `${err.name}: ${err.message}`;
}

/** A Ticketmaster staging record whose external id is already linked to `eventId`. */
export async function makeLinkedIncoming(
  eventId: string,
  startsAt = '2031-03-01T02:00:00Z',
): Promise<{ incomingId: string; externalId: string }> {
  const externalId = tagged('tm');
  await db.insert(eventExternalIds).values({ eventId, sourceType: 'TICKETMASTER', externalId });
  const [row] = await db
    .insert(incomingEvents)
    .values({
      sourceType: 'TICKETMASTER',
      externalId,
      rawData: {
        id: externalId,
        name: tagged('incoming'),
        dates: { start: { dateTime: startsAt } },
      },
    })
    .returning({ id: incomingEvents.id });
  if (!row) throw new Error('incoming insert returned no row');
  return { incomingId: row.id, externalId };
}

export async function cleanupReportRows(): Promise<void> {
  const ids = userIds.splice(0);
  const prefixedUsers = await db
    .select({ id: users.id })
    .from(users)
    .where(like(users.email, `${PREFIX}%`));
  const userIdList = [...new Set([...ids, ...prefixedUsers.map((row) => row.id)])];
  const eventRows = await db
    .select({ id: events.id })
    .from(events)
    .where(or(like(events.title, `${PREFIX}%`), like(events.slug, `${PREFIX}%`)));
  const eventIdList = eventRows.map((row) => row.id);

  if (userIdList.length > 0) {
    await db.delete(adminAuditLog).where(inArray(adminAuditLog.adminId, userIdList));
  }
  const reportScope = [
    ...(userIdList.length > 0 ? [inArray(eventReports.reporterId, userIdList)] : []),
    ...(eventIdList.length > 0 ? [inArray(eventReports.eventId, eventIdList)] : []),
  ];
  if (reportScope.length > 0) await db.delete(eventReports).where(or(...reportScope));
  // incoming_events.matched_event_id is NO ACTION, so the pipeline's records go before the events.
  const incomingScope = [
    like(incomingEvents.externalId, `${PREFIX}%`),
    ...(eventIdList.length > 0 ? [inArray(incomingEvents.matchedEventId, eventIdList)] : []),
  ];
  await db.delete(incomingEvents).where(or(...incomingScope));
  // community_submissions.merged_event_id is NO ACTION too (report-review submitters fixtures).
  await db.delete(communitySubmissions).where(like(communitySubmissions.eventTitle, `${PREFIX}%`));
  if (eventIdList.length > 0) await db.delete(events).where(inArray(events.id, eventIdList));
  await db.delete(venues).where(like(venues.name, `${PREFIX}%`));
  await db.delete(artists).where(like(artists.name, `${PREFIX}%`));
  if (userIdList.length > 0) await db.delete(users).where(inArray(users.id, userIdList));
}
