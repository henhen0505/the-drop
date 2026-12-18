import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { eq, inArray, like, or, sql } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { syncStatus } from '../../src/db/schema/admin';
import { artists } from '../../src/db/schema/artists';
import { events } from '../../src/db/schema/events';
import { incomingEvents } from '../../src/db/schema/event-sources';
import { venues } from '../../src/db/schema/venues';
import {
  DedupDrainStoppedError,
  drainPending,
  processIncomingEvent,
} from '../../src/dedup/processor';
import { fetchAllEvents } from '../../src/integrations/ticketmaster';
import { syncTicketmaster } from '../../src/modules/admin/sync.service';
import { logger } from '../../src/utils/logger';
import { pgErrorCode } from '../../src/utils/pg-error';

// RD-15: the dedup drain against real lock conflicts and real statement cancellations. Real
// Postgres, migrations applied (see vitest.realdb.config.ts). The drain is global, so every
// assertion is about this file's own rows (PREFIX), never about totals.

vi.mock('../../src/integrations/ticketmaster', () => ({ fetchAllEvents: vi.fn() }));

const PREFIX = `rd15-${randomUUID().slice(0, 8)}`;
const DAY_MS = 24 * 60 * 60 * 1000;
const holders: Client[] = [];
let dayCounter = 0;

/** A Discovery-shaped record. Each one gets its own day and venue, so dedup creates one event each. */
function tmRecord(externalId: string): Record<string, unknown> {
  dayCounter += 1;
  return {
    id: externalId,
    name: `${PREFIX} Show ${dayCounter}`,
    info: 'Doors at eight',
    dates: {
      start: { dateTime: new Date(Date.now() + (40 + dayCounter * 5) * DAY_MS).toISOString() },
    },
    _embedded: {
      venues: [
        {
          name: `${PREFIX} Hall ${dayCounter}`,
          city: { name: 'Testville' },
          state: { stateCode: 'NY' },
        },
      ],
      attractions: [{ name: `${PREFIX} Act ${dayCounter}` }],
    },
  };
}

interface StageOptions {
  /** Backdated so the drain picks it before any row another file left behind. */
  age?: number;
  note?: string;
  rawData?: unknown;
}

async function stage(externalId: string, options: StageOptions = {}): Promise<string> {
  const [row] = await db
    .insert(incomingEvents)
    .values({
      sourceType: 'TICKETMASTER',
      externalId,
      rawData: options.rawData ?? tmRecord(externalId),
      status: 'PENDING',
      error: options.note ?? null,
      createdAt: new Date(Date.UTC(2000, 0, 1, 0, 0, options.age ?? 0)),
    })
    .returning({ id: incomingEvents.id });
  return row!.id;
}

async function rowOf(id: string) {
  const [row] = await db.select().from(incomingEvents).where(eq(incomingEvents.id, id));
  return row!;
}

/** Processes one record so the event exists, then stages a second record with the same external id. */
async function eventWithLinkedRecord(name: string): Promise<{ eventId: string; linkedId: string }> {
  const externalId = `${PREFIX}-${name}`;
  const first = await stage(externalId);
  const done = await processIncomingEvent(first);
  expect(done.status).toBe('PROCESSED');
  const eventId = (await rowOf(first)).matchedEventId!;
  const linkedId = await stage(externalId, { age: 1 });
  return { eventId, linkedId };
}

/** A raw connection holding the event row FOR SHARE, which blocks the merge's FOR NO KEY UPDATE. */
async function holdEventShare(eventId: string): Promise<Client> {
  const holder = new Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  holders.push(holder);
  await holder.query('begin');
  await holder.query('select id from events where id = $1 for share', [eventId]);
  return holder;
}

async function release(holder: Client): Promise<void> {
  await holder.query('commit');
}

async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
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

interface DedupWarn {
  event?: string;
  outcome?: string;
  incomingId?: string;
  code?: string;
}

function captureDedupWarns(): { all: DedupWarn[]; waitFor: (match: DedupWarn) => Promise<void> } {
  const all: DedupWarn[] = [];
  const waiters: Array<{ match: DedupWarn; resolve: () => void }> = [];
  vi.spyOn(logger, 'warn').mockImplementation(((fields: unknown) => {
    const fields_ = fields as DedupWarn;
    if (fields_?.event !== 'dedup') return;
    all.push(fields_);
    for (const waiter of [...waiters]) {
      if (Object.entries(waiter.match).every(([k, v]) => fields_[k as keyof DedupWarn] === v)) {
        waiters.splice(waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    }
  }) as never);
  return {
    all,
    waitFor: (match) =>
      new Promise((resolve) => {
        waiters.push({ match, resolve });
      }),
  };
}

/** A trigger that cancels the statement (SQLSTATE 57014) when a row of this file moves to `status`. */
async function installCancelTrigger(name: string, status: string, pattern: string): Promise<void> {
  await dropTrigger(name);
  await db.execute(
    sql.raw(`
    create function ${name}_fn() returns trigger language plpgsql as $$
    begin
      if new.status = '${status}' and new.external_id like '${pattern}' then
        raise exception '${name} test cancel' using errcode = 'query_canceled';
      end if;
      return new;
    end $$`),
  );
  await db.execute(
    sql.raw(
      `create trigger ${name} before update on incoming_events for each row execute function ${name}_fn()`,
    ),
  );
}

async function dropTrigger(name: string): Promise<void> {
  await db.execute(sql.raw(`drop trigger if exists ${name} on incoming_events`));
  await db.execute(sql.raw(`drop function if exists ${name}_fn()`));
}

async function cleanup(): Promise<void> {
  const eventRows = await db
    .select({ id: events.id })
    .from(events)
    .where(like(events.title, `${PREFIX}%`));
  const eventIds = eventRows.map((row) => row.id);
  // incoming_events.matched_event_id is NO ACTION, so staged rows go before their events.
  await db
    .delete(incomingEvents)
    .where(
      or(
        like(incomingEvents.externalId, `${PREFIX}%`),
        ...(eventIds.length > 0 ? [inArray(incomingEvents.matchedEventId, eventIds)] : []),
      ),
    );
  if (eventIds.length > 0) await db.delete(events).where(inArray(events.id, eventIds));
  await db.delete(venues).where(like(venues.name, `${PREFIX}%`));
  await db.delete(artists).where(like(artists.name, `${PREFIX}%`));
}

beforeAll(async () => {
  vi.mocked(fetchAllEvents).mockResolvedValue([]);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(fetchAllEvents).mockResolvedValue([]);
  for (const holder of holders.splice(0)) await holder.end().catch(() => undefined);
  for (const name of ['rd15d_cancel', 'rd15e_cancel', 'rd15f_cancel']) await dropTrigger(name);
  await cleanup();
});

afterAll(async () => {
  try {
    await db.delete(syncStatus).where(eq(syncStatus.sourceType, 'TICKETMASTER'));
    const left = await db.execute(sql`select tgname from pg_trigger where tgname like 'rd15%'`);
    expect(left.rows).toHaveLength(0);
  } finally {
    await pool.end();
  }
});

describe('RD-15: the dedup drain under lock conflicts and cancelled statements', () => {
  it('RD-15a retries a lock conflict within the drain lock timeout and processes the record once the lock is free', async () => {
    const { eventId, linkedId } = await eventWithLinkedRecord('a');
    const warns = captureDedupWarns();
    const holder = await holdEventShare(eventId);

    const started = Date.now();
    const run = processIncomingEvent(linkedId);
    let firstRetryAfterMs: number;
    try {
      await within(warns.waitFor({ outcome: 'retry', incomingId: linkedId }), 8_000, 'first retry');
      firstRetryAfterMs = Date.now() - started;
    } finally {
      await release(holder);
    }
    const result = await within(run, 10_000, 'processIncomingEvent after the lock was freed');

    expect(firstRetryAfterMs).toBeLessThan(4_500);
    expect(warns.all.find((w) => w.outcome === 'retry')).toMatchObject({ code: '55P03' });
    expect(result).toMatchObject({
      status: 'PROCESSED',
      decision: 'AUTO_MERGE',
      matchedEventId: eventId,
    });
    expect(await rowOf(linkedId)).toMatchObject({
      status: 'PROCESSED',
      error: null,
      matchedEventId: eventId,
    });
  });

  it('RD-15b defers a record whose lock is held through every attempt: still PENDING, never FAILED', async () => {
    const { eventId, linkedId } = await eventWithLinkedRecord('b');
    const warns = captureDedupWarns();
    const holder = await holdEventShare(eventId);

    const started = Date.now();
    let result;
    try {
      result = await within(processIncomingEvent(linkedId), 15_000, 'processIncomingEvent');
    } finally {
      await release(holder);
    }
    const elapsed = Date.now() - started;

    expect(result).toMatchObject({ status: 'DEFERRED', error: '55P03' });
    expect(elapsed).toBeGreaterThanOrEqual(9_000);
    expect(await rowOf(linkedId)).toMatchObject({
      status: 'PENDING',
      error: 'Deferred (55P03)',
      processedAt: null,
      matchedEventId: null,
    });
    const mine = warns.all.filter((w) => w.incomingId === linkedId);
    expect(mine.filter((w) => w.outcome === 'retry')).toHaveLength(2);
    expect(mine.filter((w) => w.outcome === 'deferred')).toHaveLength(1);
  });

  it('RD-15c drainPending defers the held record once, finishes the rest, and never picks it again in the run', async () => {
    const { eventId, linkedId: r1 } = await eventWithLinkedRecord('c');
    const r2 = await stage(`${PREFIX}-c2`, { age: 2 });
    const r3 = await stage(`${PREFIX}-c3`, { age: 3 });
    const warns = captureDedupWarns();
    const holder = await holdEventShare(eventId);

    const drain = drainPending(50);
    try {
      await within(drain, 20_000, 'drainPending');
    } finally {
      await release(holder);
      await drain.catch(() => undefined);
    }

    expect((await rowOf(r1)).status).toBe('PENDING');
    expect((await rowOf(r2)).status).toBe('PROCESSED');
    expect((await rowOf(r3)).status).toBe('PROCESSED');
    const attempts = warns.all.filter((w) => w.incomingId === r1);
    expect(attempts.map((w) => w.outcome)).toEqual(['retry', 'retry', 'deferred']);
  });

  it('RD-15d a cancelled statement defers records, then the circuit breaker stops the run with a payload-free last_error', async () => {
    await installCancelTrigger('rd15d_cancel', 'PROCESSED', `${PREFIX}-d%`);
    const ids: string[] = [];
    for (let i = 1; i <= 4; i++) ids.push(await stage(`${PREFIX}-d${i}`, { age: i }));

    const failure = await within(
      syncTicketmaster().then(
        () => undefined,
        (err: unknown) => err,
      ),
      20_000,
      'syncTicketmaster',
    );

    expect(failure).toBeInstanceOf(DedupDrainStoppedError);
    expect(pgErrorCode(failure)).toBe('57014');
    expect((failure as Error).message).not.toContain('Failed query');
    expect((failure as Error).message).not.toContain(PREFIX);
    const rows = await Promise.all(ids.map(rowOf));
    expect(rows.every((row) => row.status === 'PENDING')).toBe(true);
    expect(rows.filter((row) => row.error === 'Deferred (57014)')).toHaveLength(3);
    expect(rows.filter((row) => row.error === null)).toHaveLength(1);
    const [status] = await db
      .select()
      .from(syncStatus)
      .where(eq(syncStatus.sourceType, 'TICKETMASTER'));
    expect(status?.lastError).toBe('Database error (57014) during Ticketmaster sync');
    expect(status?.lastError).not.toContain('Failed query');
    expect(status?.lastError).not.toContain('params:');
    expect(status?.lastError).not.toContain(PREFIX);
  });

  it('RD-15e rows already deferred cannot starve a fresh record, and three stuck marked rows end the marked pass without failing the run', async () => {
    await installCancelTrigger('rd15e_cancel', 'PROCESSED', `${PREFIX}-e-bad%`);
    const healed = await stage(`${PREFIX}-e-healed`, { age: 1, note: 'Deferred (57014)' });
    const bad: string[] = [];
    for (let i = 1; i <= 3; i++) {
      bad.push(await stage(`${PREFIX}-e-bad${i}`, { age: 1 + i, note: 'Deferred (57014)' }));
    }
    const fresh = await stage(`${PREFIX}-e-fresh`, { age: 10 });

    const result = await within(syncTicketmaster(), 20_000, 'syncTicketmaster');

    expect(result.eventsDeferred).toBe(3);
    expect(await rowOf(fresh)).toMatchObject({ status: 'PROCESSED', error: null });
    // A deferred row that later succeeds loses its note.
    expect(await rowOf(healed)).toMatchObject({ status: 'PROCESSED', error: null });
    for (const id of bad) {
      expect(await rowOf(id)).toMatchObject({ status: 'PENDING', error: 'Deferred (57014)' });
    }
    const [status] = await db
      .select()
      .from(syncStatus)
      .where(eq(syncStatus.sourceType, 'TICKETMASTER'));
    expect(status?.lastError).toBe('Succeeded; 3 records deferred in the drain (57014: 3)');
    expect(status?.lastSuccessAt).toBeInstanceOf(Date);
  });

  it('RD-15f a failed row whose FAILED write also fails is attempted once per run, not forever', async () => {
    await installCancelTrigger('rd15f_cancel', 'FAILED', `${PREFIX}-f-%`);
    const errors = vi.spyOn(logger, 'error').mockImplementation(() => undefined);
    const bad = await stage(`${PREFIX}-f-bad`, { age: 1, rawData: {} });
    const fresh = await stage(`${PREFIX}-f-fresh`, { age: 2 });

    const drain = drainPending(50);
    try {
      await within(drain, 10_000, 'drainPending with an unrecordable failure');
    } finally {
      await dropTrigger('rd15f_cancel');
      await drain.catch(() => undefined);
    }

    const attempts = errors.mock.calls.filter(
      ([fields, message]) =>
        message === 'dedup: processing failed' &&
        (fields as { incomingId?: string }).incomingId === bad,
    );
    expect(attempts).toHaveLength(1);
    expect((await rowOf(bad)).status).toBe('PENDING');
    expect((await rowOf(fresh)).status).toBe('PROCESSED');
  });

  it('RD-15g defers a record whose backend is terminated while it waits on a lock, although the rollback error carries no code', async () => {
    const { eventId, linkedId } = await eventWithLinkedRecord('g');
    const warns = captureDedupWarns();
    const holder = await holdEventShare(eventId);
    const killer = new Client({ connectionString: process.env.DATABASE_URL });
    await killer.connect();
    holders.push(killer);

    const run = processIncomingEvent(linkedId);
    let result;
    try {
      const deadline = Date.now() + 8_000;
      let pid: number | undefined;
      while (pid === undefined) {
        const { rows } = await killer.query<{ pid: number }>(
          `select pid from pg_stat_activity
           where datname = current_database() and pid <> pg_backend_pid()
             and wait_event_type = 'Lock' and query ilike '%for no key update%'`,
        );
        pid = rows[0]?.pid;
        if (pid === undefined) {
          if (Date.now() > deadline) throw new Error('the drain never started waiting on the lock');
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      }
      await killer.query('select pg_terminate_backend($1)', [pid]);
      result = await within(run, 10_000, 'processIncomingEvent after its backend was terminated');
    } finally {
      await release(holder);
    }

    expect(result).toMatchObject({ status: 'DEFERRED', error: '57P01' });
    expect(await rowOf(linkedId)).toMatchObject({
      status: 'PENDING',
      error: 'Deferred (57P01)',
      processedAt: null,
    });
    expect(warns.all.filter((w) => w.incomingId === linkedId).map((w) => w.outcome)).toEqual([
      'deferred',
    ]);
  });
});
