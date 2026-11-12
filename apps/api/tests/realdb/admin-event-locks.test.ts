import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq, inArray, like } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { artists } from '../../src/db/schema/artists';
import { events } from '../../src/db/schema/events';
import { users } from '../../src/db/schema/users';
import { venues } from '../../src/db/schema/venues';
import { acquireDedupLock } from '../../src/dedup/lock';
import { syncVenueTimezoneToEvents } from '../../src/dedup/venue-matcher';
import { createAdminEvent, updateAdminEvent } from '../../src/modules/admin/admin-event.service';
import { ValidationError } from '../../src/utils/errors';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). Event writes against the dedup
// lock order and against rows deleted after the existence check. Venues and artists are created with
// plain inserts, so nothing here depends on the admin venue API. Every row is tagged with a random
// UUID under the prefix and deleted afterwards.

const PREFIX = 'realdb-ael-';
const userIds: string[] = [];
const venueIds: string[] = [];
const artistIds: string[] = [];

const tagged = (label: string) => `${PREFIX}${label}-${randomUUID()}`;
const noop = () => undefined;
// dedup/lock.ts keeps this key private; it must match DEDUP_LOCK_KEY there. A single bigint key below
// 2^32 shows in pg_locks as classid 0 (high 32 bits), objid (low 32 bits), objsubid 1.
const DEDUP_LOCK_KEY = 7_331_001;

async function makeAdmin(): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(users)
    .values({
      email: `realdb-${tag}@example.test`,
      displayName: `realdb-user-${tag}`,
      role: 'ADMIN',
    })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert returned no row');
  userIds.push(row.id);
  return row.id;
}

async function makeVenue(timezone: string | null = null): Promise<string> {
  const name = tagged('venue');
  const [row] = await db
    .insert(venues)
    .values({ name, slug: name, city: tagged('city'), timezone })
    .returning({ id: venues.id });
  if (!row) throw new Error('venue insert returned no row');
  venueIds.push(row.id);
  return row.id;
}

async function makeArtist(): Promise<string> {
  const name = tagged('artist');
  const [row] = await db.insert(artists).values({ name, slug: name }).returning({ id: artists.id });
  if (!row) throw new Error('artist insert returned no row');
  artistIds.push(row.id);
  return row.id;
}

/** An unstamped Ticketmaster event with no venue. */
async function makeEvent(): Promise<{ id: string; updatedAt: Date }> {
  const title = tagged('event');
  const [row] = await db
    .insert(events)
    .values({
      title,
      slug: title,
      startsAt: new Date('2030-01-01T00:00:00Z'),
      timezone: 'America/New_York',
      primarySource: 'TICKETMASTER',
      confidence: 'TRUSTED_SOURCE',
      fieldProvenance: {},
    })
    .returning({ id: events.id, updatedAt: events.updatedAt });
  if (!row) throw new Error('event insert returned no row');
  return row;
}

async function eventRow(id: string) {
  const [row] = await db.select().from(events).where(eq(events.id, id));
  if (!row) throw new Error('event vanished');
  return row;
}

async function pollCount(text: string, params: unknown[], label: string) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const { rows } = await pool.query<{ n: number }>(text, params);
    if ((rows[0]?.n ?? 0) >= 1) return;
    if (Date.now() > deadline) throw new Error(`${label}: never happened within 5s`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const waitForWaiterOn = (pid: number) =>
  pollCount(
    'SELECT count(*)::int AS n FROM pg_stat_activity ' +
      'WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))',
    [pid],
    `waiter on backend ${pid}`,
  );

const waitForAdvisoryWaiter = () =>
  pollCount(
    'SELECT count(*)::int AS n FROM pg_locks ' +
      "WHERE locktype = 'advisory' AND NOT granted " +
      'AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) ' +
      'AND classid = 0 AND objid = $1 AND objsubid = 1',
    [DEDUP_LOCK_KEY],
    'advisory lock waiter',
  );

/** A raw transaction with an uncommitted DELETE of one row, on its own connection. */
async function holdDelete(table: 'venues' | 'artists', id: string) {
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
    await client.query(`DELETE FROM ${table} WHERE id = $1`, [id]);
    return {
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

afterEach(async () => {
  const adminIds = userIds.splice(0);
  const venueIdList = venueIds.splice(0);
  const artistIdList = artistIds.splice(0);
  if (adminIds.length > 0) {
    await db.delete(adminAuditLog).where(inArray(adminAuditLog.adminId, adminIds));
  }
  await db.delete(events).where(like(events.title, `${PREFIX}%`));
  if (venueIdList.length > 0) await db.delete(venues).where(inArray(venues.id, venueIdList));
  if (artistIdList.length > 0) await db.delete(artists).where(inArray(artists.id, artistIdList));
  if (adminIds.length > 0) await db.delete(users).where(inArray(users.id, adminIds));
});

afterAll(async () => {
  await pool.end();
});

const newEvent = (venueId: string | undefined, ids: string[] = []) => ({
  title: tagged('created'),
  startsAt: new Date('2030-02-01T00:00:00Z'),
  venueId,
  artistIds: ids,
  genreIds: [],
  status: 'DRAFT' as const,
});

describe('updateAdminEvent dedup lock order', () => {
  it('naming a venue queues behind the dedup lock and then sees the venue timezone that holder committed', async () => {
    const admin = await makeAdmin();
    const venue = await makeVenue('America/New_York');
    const event = await makeEvent();

    // The holder changes the venue's zone and cascades it to the events already there (none), then
    // parks with the dedup lock. An edit that moved the event onto the venue without waiting would
    // copy the old zone and never be cascaded.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = db.transaction(async (tx) => {
      await acquireDedupLock(tx);
      await tx.update(venues).set({ timezone: 'America/Chicago' }).where(eq(venues.id, venue));
      await syncVenueTimezoneToEvents(tx, venue, 'America/Chicago');
      locked();
      await gate;
    });
    holder.catch(noop);

    let edit: Promise<unknown> | undefined;
    try {
      await Promise.race([lockTaken, holder]);
      edit = updateAdminEvent(admin, event.id, {
        expectedUpdatedAt: event.updatedAt,
        venueId: venue,
      } as never);
      edit.catch(noop);
      await waitForAdvisoryWaiter();
      release();
      await holder;
      await edit;
    } finally {
      release();
      await Promise.allSettled([holder, edit]);
    }

    const row = await eventRow(event.id);
    expect(row.venueId).toBe(venue);
    expect(row.timezone).toBe('America/Chicago');
  });
});

describe("late foreign key violations map to the check's 400", () => {
  it('createAdminEvent: a venue deleted after the check is a venueId 400', async () => {
    const admin = await makeAdmin();
    const venue = await makeVenue();
    const deleter = await holdDelete('venues', venue);
    let create: Promise<unknown> | undefined;
    try {
      create = createAdminEvent(admin, newEvent(venue));
      create.catch(noop);
      await waitForWaiterOn(deleter.pid); // the check saw the venue; the insert's FK check queues
      await deleter.commit();
      const err = await create.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect(err).toMatchObject({ message: 'Venue not found', details: { field: 'venueId' } });
    } finally {
      await deleter.abandon();
      await Promise.allSettled([create]);
    }
    expect(
      await db
        .select()
        .from(events)
        .where(like(events.title, `${PREFIX}created-%`)),
    ).toHaveLength(0);
  });

  it('createAdminEvent: an artist deleted after the check is an artistIds 400 naming it', async () => {
    const admin = await makeAdmin();
    const artist = await makeArtist();
    const deleter = await holdDelete('artists', artist);
    let create: Promise<unknown> | undefined;
    try {
      create = createAdminEvent(admin, newEvent(undefined, [artist]));
      create.catch(noop);
      await waitForWaiterOn(deleter.pid);
      await deleter.commit();
      const err = await create.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect(err).toMatchObject({
        message: 'Unknown artist IDs',
        details: { field: 'artistIds', missing: [artist] },
      });
    } finally {
      await deleter.abandon();
      await Promise.allSettled([create]);
    }
    expect(
      await db
        .select()
        .from(events)
        .where(like(events.title, `${PREFIX}created-%`)),
    ).toHaveLength(0);
  });

  it('updateAdminEvent: a venue deleted after the check is a venueId 400 and the event is unchanged', async () => {
    const admin = await makeAdmin();
    const venue = await makeVenue();
    const event = await makeEvent();
    const deleter = await holdDelete('venues', venue);
    let edit: Promise<unknown> | undefined;
    try {
      edit = updateAdminEvent(admin, event.id, {
        expectedUpdatedAt: event.updatedAt,
        venueId: venue,
      } as never);
      edit.catch(noop);
      await waitForWaiterOn(deleter.pid);
      await deleter.commit();
      const err = await edit.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ValidationError);
      expect(err).toMatchObject({ message: 'Venue not found', details: { field: 'venueId' } });
    } finally {
      await deleter.abandon();
      await Promise.allSettled([edit]);
    }
    expect((await eventRow(event.id)).venueId).toBeNull();
  });
});
