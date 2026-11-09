import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { events } from '../../src/db/schema/events';
import { venues } from '../../src/db/schema/venues';
import { acquireDedupLock } from '../../src/dedup/lock';
import { createCanonicalEvent, mergeIntoEvent } from '../../src/dedup/merger';
import type { NormalizedEvent } from '../../src/dedup/types';
import { fillVenueGeo, syncVenueTimezoneToEvents } from '../../src/dedup/venue-matcher';
import { pgErrorCode } from '../../src/utils/pg-error';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). The PT-a SQL (guarded UPDATEs with
// jsonb_set and ->>, the jsonb `?` operator, the INSERT subquery, FOR NO KEY UPDATE) is only ever
// generated as text by the unit tests; these run it for real. Every row is created here with a unique
// name and deleted afterwards.
//
// The rule fillVenueGeo implements, per field (timezone; latitude and longitude as one pair): write
// only when provenance is not 'ADMIN' AND (the current value is null OR its provenance is this same
// source) AND the value differs. So a different source never overwrites a value another source owns,
// and a non-null value with no provenance key is never overwritten either.

const LA = 'America/Los_Angeles';
const CHI = 'America/Chicago';
const DEFAULT_TZ = 'America/New_York';

const venueIds: string[] = [];
const eventIds: string[] = [];

async function makeVenue(overrides: Partial<typeof venues.$inferInsert> = {}): Promise<string> {
  const tag = randomUUID();
  const [venue] = await db
    .insert(venues)
    .values({
      name: `realdb-venue-${tag}`,
      slug: `realdb-venue-${tag}`,
      city: 'Realdbville',
      ...overrides,
    })
    .returning({ id: venues.id });
  if (!venue) throw new Error('venue insert returned no row');
  venueIds.push(venue.id);
  return venue.id;
}

async function makeEvent(
  venueId: string | null,
  overrides: Partial<typeof events.$inferInsert> = {},
): Promise<string> {
  const tag = randomUUID();
  const [event] = await db
    .insert(events)
    .values({
      title: `realdb-event-${tag}`,
      slug: `realdb-event-${tag}`,
      startsAt: new Date('2030-01-01T02:00:00Z'),
      venueId,
      // The column default is ADMIN, which the cascade excludes; default to a non-admin source.
      primarySource: 'COMMUNITY',
      ...overrides,
    })
    .returning({ id: events.id });
  if (!event) throw new Error('event insert returned no row');
  eventIds.push(event.id);
  return event.id;
}

async function venueRow(id: string) {
  const [row] = await db.select().from(venues).where(eq(venues.id, id));
  if (!row) throw new Error('venue vanished');
  return row;
}

async function eventRow(id: string) {
  const [row] = await db.select().from(events).where(eq(events.id, id));
  if (!row) throw new Error('event vanished');
  return row;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function incoming(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    title: `realdb-incoming-${randomUUID()}`,
    startsAt: '2030-01-01T02:00:00Z',
    endsAt: null,
    venueName: null,
    venueCity: null,
    venueState: null,
    venueTicketmasterId: null,
    venueSeatgeekId: null,
    artistNames: [],
    description: null,
    imageUrl: null,
    ticketUrl: null,
    priceMinCents: null,
    priceMaxCents: null,
    sourceUrl: null,
    externalId: null,
    ...overrides,
  };
}

afterEach(async () => {
  // event_sources, external ids and ticket links cascade with the event.
  if (eventIds.length > 0) await db.delete(events).where(inArray(events.id, eventIds.splice(0)));
  if (venueIds.length > 0) await db.delete(venues).where(inArray(venues.id, venueIds.splice(0)));
});

afterAll(async () => {
  await pool.end();
});

describe('fillVenueGeo against real Postgres', () => {
  const geo = { venueTimezone: LA, venueLatitude: 34.05, venueLongitude: -118.24 };

  it('fills a NULL timezone and coordinates and stamps the source (jsonb_set and ->> run)', async () => {
    const id = await makeVenue();

    const result = await db.transaction((tx) => fillVenueGeo(tx, id, geo, 'TICKETMASTER'));

    expect(result).toEqual({ timezoneChanged: true, coordinatesChanged: true });
    const row = await venueRow(id);
    expect(row.timezone).toBe(LA);
    expect(row.latitude).toBe(34.05);
    expect(row.longitude).toBe(-118.24);
    expect(row.fieldProvenance).toMatchObject({
      timezone: 'TICKETMASTER',
      latitude: 'TICKETMASTER',
      longitude: 'TICKETMASTER',
    });
  });

  it('keeps provenance keys it does not touch', async () => {
    const id = await makeVenue({ fieldProvenance: { name: 'ADMIN', city: 'COMMUNITY' } });

    await db.transaction((tx) => fillVenueGeo(tx, id, geo, 'TICKETMASTER'));

    expect((await venueRow(id)).fieldProvenance).toMatchObject({
      name: 'ADMIN',
      city: 'COMMUNITY',
      timezone: 'TICKETMASTER',
    });
  });

  it('never overwrites a timezone stamped ADMIN, nor coordinates stamped ADMIN', async () => {
    const id = await makeVenue({
      timezone: CHI,
      latitude: 41.88,
      longitude: -87.63,
      fieldProvenance: { timezone: 'ADMIN', latitude: 'ADMIN', longitude: 'ADMIN' },
    });

    const result = await db.transaction((tx) => fillVenueGeo(tx, id, geo, 'TICKETMASTER'));

    expect(result).toEqual({ timezoneChanged: false, coordinatesChanged: false });
    const row = await venueRow(id);
    expect(row.timezone).toBe(CHI);
    expect(row.latitude).toBe(41.88);
    expect(row.longitude).toBe(-87.63);
    expect(row.fieldProvenance).toMatchObject({ timezone: 'ADMIN', latitude: 'ADMIN' });
  });

  it('never fills a NULL field that is stamped ADMIN (an admin cleared it)', async () => {
    const id = await makeVenue({ fieldProvenance: { timezone: 'ADMIN' } });

    const result = await db.transaction((tx) => fillVenueGeo(tx, id, geo, 'TICKETMASTER'));

    expect(result.timezoneChanged).toBe(false);
    expect((await venueRow(id)).timezone).toBeNull();
  });

  it('is a no-op for an identical value: updated_at is not bumped', async () => {
    const id = await makeVenue();
    await db.transaction((tx) => fillVenueGeo(tx, id, geo, 'TICKETMASTER'));
    const before = await venueRow(id);
    await sleep(50); // the updated_at trigger uses now(), so a rewrite would show as a later timestamp

    const again = await db.transaction((tx) => fillVenueGeo(tx, id, geo, 'TICKETMASTER'));

    expect(again).toEqual({ timezoneChanged: false, coordinatesChanged: false });
    expect((await venueRow(id)).updatedAt.getTime()).toBe(before.updatedAt.getTime());
  });

  it('lets the same source refresh its own value, which does bump updated_at', async () => {
    const id = await makeVenue();
    await db.transaction((tx) => fillVenueGeo(tx, id, geo, 'TICKETMASTER'));
    const before = await venueRow(id);
    await sleep(50);

    const result = await db.transaction((tx) =>
      fillVenueGeo(tx, id, { venueTimezone: CHI }, 'TICKETMASTER'),
    );

    expect(result.timezoneChanged).toBe(true);
    const row = await venueRow(id);
    expect(row.timezone).toBe(CHI);
    expect(row.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
  });

  it('does not let a different source overwrite a value another source owns', async () => {
    const id = await makeVenue();
    await db.transaction((tx) => fillVenueGeo(tx, id, geo, 'TICKETMASTER'));

    const result = await db.transaction((tx) =>
      fillVenueGeo(
        tx,
        id,
        { venueTimezone: CHI, venueLatitude: 41.88, venueLongitude: -87.63 },
        'SEATGEEK',
      ),
    );

    expect(result).toEqual({ timezoneChanged: false, coordinatesChanged: false });
    const row = await venueRow(id);
    expect(row.timezone).toBe(LA);
    expect(row.latitude).toBe(34.05);
    expect(row.fieldProvenance).toMatchObject({ timezone: 'TICKETMASTER' });
  });

  it('does not overwrite a non-null value that has no provenance key', async () => {
    const id = await makeVenue({ timezone: CHI, latitude: 41.88, longitude: -87.63 });

    const result = await db.transaction((tx) => fillVenueGeo(tx, id, geo, 'TICKETMASTER'));

    expect(result).toEqual({ timezoneChanged: false, coordinatesChanged: false });
    expect((await venueRow(id)).timezone).toBe(CHI);
  });

  it('fills a venue that has a half-null coordinate pair', async () => {
    const id = await makeVenue({ latitude: 10 });

    const result = await db.transaction((tx) =>
      fillVenueGeo(tx, id, { venueLatitude: 34.05, venueLongitude: -118.24 }, 'TICKETMASTER'),
    );

    expect(result.coordinatesChanged).toBe(true);
    const row = await venueRow(id);
    expect(row.latitude).toBe(34.05);
    expect(row.longitude).toBe(-118.24);
  });

  it('cascades a changed zone to unstamped events at the venue', async () => {
    const venueId = await makeVenue();
    const eventId = await makeEvent(venueId);

    await db.transaction((tx) => fillVenueGeo(tx, venueId, geo, 'TICKETMASTER'));

    expect((await eventRow(eventId)).timezone).toBe(LA);
  });
});

describe('syncVenueTimezoneToEvents against real Postgres', () => {
  it('updates unstamped non-admin events and leaves every other event alone, stamping nothing', async () => {
    const venueId = await makeVenue();
    const otherVenueId = await makeVenue();
    const unstamped = await makeEvent(venueId);
    const stamped = await makeEvent(venueId, {
      timezone: CHI,
      fieldProvenance: { timezone: 'TICKETMASTER' },
    });
    const adminVerified = await makeEvent(venueId, { confidence: 'ADMIN_VERIFIED' });
    const adminSourced = await makeEvent(venueId, { primarySource: 'ADMIN' });
    const elsewhere = await makeEvent(otherVenueId);

    const count = await db.transaction((tx) => syncVenueTimezoneToEvents(tx, venueId, LA));

    expect(count).toBe(1);
    expect((await eventRow(unstamped)).timezone).toBe(LA);
    expect((await eventRow(adminSourced)).timezone).toBe(DEFAULT_TZ);
    expect((await eventRow(stamped)).timezone).toBe(CHI);
    expect((await eventRow(adminVerified)).timezone).toBe(DEFAULT_TZ);
    expect((await eventRow(elsewhere)).timezone).toBe(DEFAULT_TZ);

    // Nothing is stamped, including on the event that changed.
    expect((await eventRow(unstamped)).fieldProvenance).toEqual({});
    expect((await eventRow(stamped)).fieldProvenance).toEqual({ timezone: 'TICKETMASTER' });
  });

  it('is a no-op when the zone already matches', async () => {
    const venueId = await makeVenue();
    await makeEvent(venueId, { timezone: LA });

    expect(await db.transaction((tx) => syncVenueTimezoneToEvents(tx, venueId, LA))).toBe(0);
  });
});

describe('createCanonicalEvent timezone against real Postgres', () => {
  const TM = { sourceType: 'TICKETMASTER' as const, externalId: null, rawData: {} };

  async function create(rec: NormalizedEvent, venueId: string | null): Promise<string> {
    const id = await db.transaction(async (tx) => {
      await acquireDedupLock(tx);
      return createCanonicalEvent(tx, rec, TM, venueId);
    });
    eventIds.push(id);
    return id;
  }

  it("takes the venue's zone through the INSERT subquery, unstamped, when the record has none", async () => {
    const venueId = await makeVenue({ timezone: LA });

    const row = await eventRow(await create(incoming(), venueId));

    expect(row.timezone).toBe(LA);
    expect(row.fieldProvenance).not.toHaveProperty('timezone');
  });

  it("uses and stamps the record's own zone", async () => {
    const venueId = await makeVenue({ timezone: LA });

    const row = await eventRow(await create(incoming({ timezone: CHI }), venueId));

    expect(row.timezone).toBe(CHI);
    expect(row.fieldProvenance).toMatchObject({ timezone: 'TICKETMASTER' });
  });

  it('gets the column default when the venue has no zone', async () => {
    const venueId = await makeVenue();

    const row = await eventRow(await create(incoming(), venueId));

    expect(row.timezone).toBe(DEFAULT_TZ);
    expect(row.fieldProvenance).not.toHaveProperty('timezone');
  });

  it('gets the column default with neither a record zone nor a venue', async () => {
    const row = await eventRow(await create(incoming(), null));

    expect(row.timezone).toBe(DEFAULT_TZ);
    expect(row.fieldProvenance).not.toHaveProperty('timezone');
  });
});

describe('mergeIntoEvent against real Postgres', () => {
  const TM = { sourceType: 'TICKETMASTER' as const, externalId: null, rawData: {} };

  it("runs the FOR NO KEY UPDATE read and applies the venue's zone, unstamped", async () => {
    const venueId = await makeVenue({ timezone: LA });
    const eventId = await makeEvent(venueId, { primarySource: 'COMMUNITY' });

    await db.transaction(async (tx) => {
      await acquireDedupLock(tx);
      await mergeIntoEvent(tx, eventId, incoming(), TM, venueId);
    });

    const row = await eventRow(eventId);
    expect(row.timezone).toBe(LA);
    expect(row.fieldProvenance).not.toHaveProperty('timezone');
  });

  it('holds the row lock: a second connection waiting for FOR NO KEY UPDATE is blocked until commit', async () => {
    const eventId = await makeEvent(null, { primarySource: 'COMMUNITY' });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });

    const merger = db.transaction(async (tx) => {
      await mergeIntoEvent(tx, eventId, incoming(), TM, null);
      locked();
      await gate; // keep the transaction (and its row lock) open
    });

    await lockTaken;
    const other = await pool.connect();
    try {
      // What an admin PATCH does: lock the same row. It must not get it while the merge is open.
      await other.query('begin');
      await other.query(`set local lock_timeout = '300ms'`);
      const blocked = await other
        .query('select id from events where id = $1 for no key update', [eventId])
        .then(
          () => null,
          (err: unknown) => pgErrorCode(err),
        );
      expect(blocked).toBe('55P03'); // lock_not_available
      await other.query('rollback');

      release();
      await merger;

      await other.query('begin');
      const free = await other.query('select id from events where id = $1 for no key update', [
        eventId,
      ]);
      expect(free.rowCount).toBe(1);
      await other.query('commit');
    } finally {
      release();
      await merger.catch(() => undefined);
      other.release();
    }
  });
});
