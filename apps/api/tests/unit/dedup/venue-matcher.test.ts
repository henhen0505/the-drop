import { beforeEach, describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { events } from '../../../src/db/schema/events';
import { venues } from '../../../src/db/schema/venues';
import type { NormalizedEvent } from '../../../src/dedup/types';
import {
  fillVenueGeo,
  resolveVenue,
  syncVenueTimezoneToEvents,
  takeGeoCounters,
} from '../../../src/dedup/venue-matcher';
import { createFakeTx, insertsInto, stepArg, updatesOf, whereOf } from '../../helpers/fake-db';

const dialect = new PgDialect();

function incomingEvent(overrides: Partial<NormalizedEvent> = {}): NormalizedEvent {
  return {
    title: 'Show',
    startsAt: '2024-10-17T02:00:00Z',
    endsAt: null,
    venueName: 'Brooklyn Mirage',
    venueCity: 'Brooklyn',
    venueState: 'ny',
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

describe('resolveVenue', () => {
  it('returns null without touching the database when the source gave no venue name or city', async () => {
    const { tx, ops } = createFakeTx();

    await expect(
      resolveVenue(tx, incomingEvent({ venueName: null }), 'TICKETMASTER'),
    ).resolves.toBeNull();
    await expect(
      resolveVenue(tx, incomingEvent({ venueCity: null }), 'TICKETMASTER'),
    ).resolves.toBeNull();
    expect(ops).toHaveLength(0);
  });

  it('matches on the Ticketmaster venue ID first', async () => {
    const { tx, ops } = createFakeTx([[{ id: 'v-tm' }]]);

    const id = await resolveVenue(
      tx,
      incomingEvent({ venueTicketmasterId: 'tm-9' }),
      'TICKETMASTER',
    );

    expect(id).toBe('v-tm');
    expect(ops).toHaveLength(1);
  });

  it('falls back to the SeatGeek venue ID', async () => {
    const { tx } = createFakeTx([[{ id: 'v-sg' }]]);

    await expect(
      resolveVenue(tx, incomingEvent({ venueSeatgeekId: 'sg-9' }), 'SEATGEEK'),
    ).resolves.toBe('v-sg');
  });

  it('reuses a same-city venue with a near-identical name and backfills the provider ID', async () => {
    const { tx, ops } = createFakeTx([
      [],
      [{ id: 'v-1', name: 'The Brooklyn Mirage', ticketmasterId: null, seatgeekId: null }],
    ]);

    const id = await resolveVenue(tx, incomingEvent({ venueSeatgeekId: 'sg-9' }), 'SEATGEEK');

    expect(id).toBe('v-1');
    const [backfill] = updatesOf(ops, venues);
    expect(stepArg(backfill!, 'set')).toMatchObject({ seatgeekId: 'sg-9' });
    expect(insertsInto(ops, venues)).toHaveLength(0);
  });

  it('does not reuse a venue whose name is only loosely similar', async () => {
    const { tx, ops } = createFakeTx([
      [{ id: 'v-x', name: 'Brooklyn Steel', ticketmasterId: null, seatgeekId: null }],
      [],
      [{ id: 'v-new' }],
    ]);

    const id = await resolveVenue(tx, incomingEvent(), 'TICKETMASTER');

    expect(id).toBe('v-new');
    expect(insertsInto(ops, venues)).toHaveLength(1);
  });

  it('creates a venue with provenance, uppercase state and provider IDs when nothing matches', async () => {
    const { tx, ops } = createFakeTx([
      [], // Ticketmaster ID lookup: miss
      [], // same-city venues: none
      [], // slug check: free
      [{ id: 'v-new' }],
    ]);

    const id = await resolveVenue(
      tx,
      incomingEvent({ venueTicketmasterId: 'tm-9' }),
      'TICKETMASTER',
    );

    expect(id).toBe('v-new');
    const [created] = insertsInto(ops, venues);
    expect(stepArg(created!, 'values')).toMatchObject({
      name: 'Brooklyn Mirage',
      slug: 'brooklyn-mirage',
      city: 'Brooklyn',
      state: 'NY',
      ticketmasterId: 'tm-9',
      primarySource: 'TICKETMASTER',
      confidence: 'TRUSTED_SOURCE',
    });
  });

  it('suffixes the slug when it is already taken', async () => {
    const { tx, ops } = createFakeTx([[], [{ id: 'other' }], [{ id: 'v-new' }]]);

    await resolveVenue(tx, incomingEvent(), 'COMMUNITY');

    const [created] = insertsInto(ops, venues);
    const { slug } = stepArg(created!, 'values') as { slug: string };
    expect(slug).not.toBe('brooklyn-mirage');
    expect(slug.startsWith('brooklyn-mirage-')).toBe(true);
  });
});

describe('fillVenueGeo', () => {
  const LA = 'America/Los_Angeles';
  const geo = { venueTimezone: LA, venueLatitude: 34.05, venueLongitude: -118.24 };

  beforeEach(() => {
    takeGeoCounters();
  });

  it('runs no query when the record carries no usable zone or coordinates', async () => {
    const { tx, ops } = createFakeTx();
    expect(await fillVenueGeo(tx, 'v-1', {}, 'TICKETMASTER')).toEqual({
      timezoneChanged: false,
      coordinatesChanged: false,
    });
    await fillVenueGeo(
      tx,
      'v-1',
      { venueTimezone: null, venueLatitude: null, venueLongitude: null },
      'TICKETMASTER',
    );
    await fillVenueGeo(tx, 'v-1', { venueTimezone: 'Mars/Olympus' }, 'TICKETMASTER');
    expect(ops).toHaveLength(0);
  });

  it('skips a coordinate pair that is not finite, out of range, half-present or exactly (0, 0)', async () => {
    const { tx, ops } = createFakeTx();
    const pairs: Array<[number | null, number | null]> = [
      [0, 0],
      [Number.NaN, 10],
      [10, Number.POSITIVE_INFINITY],
      [91, 10],
      [10, -181],
      [10, null],
    ];
    for (const [lat, lng] of pairs) {
      await fillVenueGeo(tx, 'v-1', { venueLatitude: lat, venueLongitude: lng }, 'TICKETMASTER');
    }
    expect(ops).toHaveLength(0);
  });

  it('puts the guard in the zone UPDATE WHERE: not ADMIN, null or same source, and a changed value', async () => {
    const { tx, ops } = createFakeTx([[{ id: 'v-1' }], []]);

    const result = await fillVenueGeo(tx, 'v-1', { venueTimezone: LA }, 'TICKETMASTER');

    expect(result).toEqual({ timezoneChanged: true, coordinatesChanged: false });
    const [update] = updatesOf(ops, venues);
    expect(stepArg(update!, 'set')).toMatchObject({ timezone: LA });
    const where = whereOf(update, dialect);
    expect(where.sql).toContain(`->> 'timezone'`);
    expect(where.sql).toContain(`<> 'ADMIN'`);
    expect(where.sql).toContain('is null');
    expect(where.sql).toContain('is distinct from');
    expect(where.params).toEqual(expect.arrayContaining(['v-1', 'TICKETMASTER', LA]));
  });

  it('guards both coordinate columns the same way', async () => {
    const { tx, ops } = createFakeTx([[{ id: 'v-1' }]]);

    const result = await fillVenueGeo(
      tx,
      'v-1',
      { venueLatitude: 34.05, venueLongitude: -118.24 },
      'TICKETMASTER',
    );

    expect(result).toEqual({ timezoneChanged: false, coordinatesChanged: true });
    const [update] = updatesOf(ops, venues);
    expect(stepArg(update!, 'set')).toMatchObject({ latitude: 34.05, longitude: -118.24 });
    const where = whereOf(update, dialect);
    expect(where.sql).toContain(`->> 'latitude'`);
    expect(where.sql).toContain(`->> 'longitude'`);
    expect(where.sql).toContain(`<> 'ADMIN'`);
    expect(where.sql).toContain('is distinct from');
  });

  it('never binds a value inside a quoted SQL literal', async () => {
    const { tx, ops } = createFakeTx();
    await fillVenueGeo(tx, 'v-1', geo, 'TICKETMASTER');
    expect(ops.length).toBeGreaterThan(0);
    for (const op of ops) {
      const { sql: text } = whereOf(op, dialect);
      for (const literal of text.matchAll(/'([^']*)'/g)) {
        expect(literal[1]).not.toContain('$');
      }
    }
  });

  it('reports no change and skips the cascade when the guard rejects the zone update', async () => {
    const { tx, ops } = createFakeTx([[], []]);

    const result = await fillVenueGeo(tx, 'v-1', geo, 'TICKETMASTER');

    expect(result).toEqual({ timezoneChanged: false, coordinatesChanged: false });
    expect(updatesOf(ops, events)).toHaveLength(0);
    expect(takeGeoCounters().venuesFilled).toBe(0);
  });

  it('cascades a changed zone to the venue events and counts the fill', async () => {
    const { tx, ops } = createFakeTx([[{ id: 'v-1' }], [{ id: 'e1' }, { id: 'e2' }], []]);

    await fillVenueGeo(tx, 'v-1', geo, 'TICKETMASTER');

    expect(stepArg(updatesOf(ops, events)[0]!, 'set')).toMatchObject({ timezone: LA });
    const counters = takeGeoCounters();
    expect(counters.venuesFilled).toBe(1);
    expect(counters.eventTimezonesSet).toBe(2);
  });
});

describe('syncVenueTimezoneToEvents', () => {
  it('updates only unstamped, non-admin events at the venue, without stamping', async () => {
    const { tx, ops } = createFakeTx([[{ id: 'e1' }]]);

    const count = await syncVenueTimezoneToEvents(tx, 'v-1', 'America/Chicago');

    expect(count).toBe(1);
    const [update] = updatesOf(ops, events);
    const set = stepArg(update!, 'set') as Record<string, unknown>;
    expect(set).toEqual({ timezone: 'America/Chicago' });
    const where = whereOf(update, dialect);
    expect(where.sql).toContain(`? 'timezone'`);
    expect(where.sql).toContain('is distinct from');
    expect(where.sql).toMatch(/"confidence" <> \$/);
    expect(where.sql).toMatch(/"primary_source" <> \$/);
    expect(where.params).toEqual(
      expect.arrayContaining(['v-1', 'America/Chicago', 'ADMIN_VERIFIED', 'ADMIN']),
    );
  });
});

describe('resolveVenue -- geo fill, create and counters', () => {
  const geo = { venueTimezone: 'America/Chicago', venueLatitude: 41.88, venueLongitude: -87.63 };

  beforeEach(() => {
    takeGeoCounters();
  });

  it('fills a venue found by Ticketmaster ID before returning', async () => {
    const { tx, ops } = createFakeTx([[{ id: 'v-tm' }], [{ id: 'v-tm' }]]);

    const id = await resolveVenue(
      tx,
      incomingEvent({ venueTicketmasterId: 'tm-9', ...geo }),
      'TICKETMASTER',
    );

    expect(id).toBe('v-tm');
    expect(stepArg(updatesOf(ops, venues)[0]!, 'set')).toMatchObject({
      timezone: 'America/Chicago',
    });
  });

  it('runs the fill on the SeatGeek ID path (a no-op while SeatGeek emits no geo)', async () => {
    const plain = createFakeTx([[{ id: 'v-sg' }]]);
    await resolveVenue(plain.tx, incomingEvent({ venueSeatgeekId: 'sg-9' }), 'SEATGEEK');
    expect(plain.ops).toHaveLength(1);

    const withGeo = createFakeTx([[{ id: 'v-sg' }], [{ id: 'v-sg' }]]);
    await resolveVenue(withGeo.tx, incomingEvent({ venueSeatgeekId: 'sg-9', ...geo }), 'SEATGEEK');
    expect(updatesOf(withGeo.ops, venues).length).toBeGreaterThan(0);
  });

  it('fills a venue reused through the fuzzy match', async () => {
    const { tx, ops } = createFakeTx([
      [{ id: 'v-1', name: 'The Brooklyn Mirage', ticketmasterId: null, seatgeekId: null }],
      [{ id: 'v-1' }],
    ]);

    const id = await resolveVenue(tx, incomingEvent({ ...geo }), 'TICKETMASTER');

    expect(id).toBe('v-1');
    const sets = updatesOf(ops, venues).map((op) => stepArg(op, 'set') as Record<string, unknown>);
    expect(sets.some((set) => set.timezone === 'America/Chicago')).toBe(true);
  });

  it('inserts the zone, coordinates and their provenance on the create path', async () => {
    const { tx, ops } = createFakeTx([[], [], [{ id: 'v-new' }]]);

    await resolveVenue(tx, incomingEvent({ ...geo }), 'TICKETMASTER');

    expect(stepArg(insertsInto(ops, venues)[0]!, 'values')).toMatchObject({
      timezone: 'America/Chicago',
      latitude: 41.88,
      longitude: -87.63,
      fieldProvenance: {
        name: 'TICKETMASTER',
        city: 'TICKETMASTER',
        timezone: 'TICKETMASTER',
        latitude: 'TICKETMASTER',
        longitude: 'TICKETMASTER',
      },
    });
    expect(takeGeoCounters().venuesFilled).toBe(1);
  });

  it('inserts null geo and no geo provenance when the record has none', async () => {
    const { tx, ops } = createFakeTx([[], [], [{ id: 'v-new' }]]);

    await resolveVenue(tx, incomingEvent(), 'COMMUNITY');

    const values = stepArg(insertsInto(ops, venues)[0]!, 'values') as Record<string, unknown>;
    expect(values.timezone).toBeNull();
    expect(values.latitude).toBeNull();
    expect(values.longitude).toBeNull();
    expect(values.fieldProvenance).toEqual({ name: 'COMMUNITY', city: 'COMMUNITY' });
  });

  it('counts Ticketmaster records that carry neither zone nor coordinates, and no others', async () => {
    const tm = createFakeTx([[], [], [{ id: 'v-new' }]]);
    await resolveVenue(tm.tx, incomingEvent(), 'TICKETMASTER');
    const community = createFakeTx([[], [], [{ id: 'v-new' }]]);
    await resolveVenue(community.tx, incomingEvent(), 'COMMUNITY');
    const withGeo = createFakeTx([[], [], [{ id: 'v-new' }]]);
    await resolveVenue(withGeo.tx, incomingEvent({ ...geo }), 'TICKETMASTER');

    expect(takeGeoCounters().tmRecordsMissingGeo).toBe(1);
  });
});

describe('sync write set on venues', () => {
  // What a sync may write to a venue row. Anything else would let a sync overwrite a curated field.
  const ALLOWED = new Set([
    'ticketmasterId',
    'seatgeekId',
    'timezone',
    'latitude',
    'longitude',
    'fieldProvenance',
    'updatedAt',
  ]);
  const geo = { venueTimezone: 'America/Chicago', venueLatitude: 41.88, venueLongitude: -87.63 };
  const both = { venueTicketmasterId: 'tm-9', venueSeatgeekId: 'sg-9', ...geo };
  const reusable = {
    id: 'v-1',
    name: 'The Brooklyn Mirage',
    ticketmasterId: null,
    seatgeekId: null,
  };

  beforeEach(() => {
    takeGeoCounters();
  });

  function venueSets(ops: ReturnType<typeof createFakeTx>['ops']) {
    return updatesOf(ops, venues).map((op) => ({
      op,
      set: stepArg(op, 'set') as Record<string, unknown>,
    }));
  }

  it('writes only allowed keys on the Ticketmaster ID hit, SeatGeek ID hit and fuzzy reuse paths', async () => {
    const tmHit = createFakeTx([[{ id: 'v-1' }], [{ id: 'v-1' }], [], [{ id: 'v-1' }]]);
    await resolveVenue(tmHit.tx, incomingEvent({ ...both }), 'TICKETMASTER');

    const sgHit = createFakeTx([[{ id: 'v-1' }], [{ id: 'v-1' }], [], [{ id: 'v-1' }]]);
    await resolveVenue(sgHit.tx, incomingEvent({ ...both, venueTicketmasterId: null }), 'SEATGEEK');

    const reuse = createFakeTx([[], [], [reusable], [], [{ id: 'v-1' }], [], [{ id: 'v-1' }]]);
    await resolveVenue(reuse.tx, incomingEvent({ ...both }), 'TICKETMASTER');

    for (const run of [tmHit, sgHit, reuse]) {
      expect(venueSets(run.ops).length).toBeGreaterThan(0);
    }
    for (const { set } of [tmHit, sgHit, reuse].flatMap((run) => venueSets(run.ops))) {
      for (const key of Object.keys(set)) expect(ALLOWED.has(key)).toBe(true);
    }
  });

  it('never writes name, slug, city, address or any other curated column', async () => {
    const reuse = createFakeTx([[], [], [reusable], [], [{ id: 'v-1' }], [], [{ id: 'v-1' }]]);
    await resolveVenue(reuse.tx, incomingEvent({ ...both }), 'TICKETMASTER');

    const keys = venueSets(reuse.ops).flatMap(({ set }) => Object.keys(set));
    expect(keys.length).toBeGreaterThan(0);
    for (const curated of ['name', 'slug', 'city', 'state', 'country', 'address', 'capacity']) {
      expect(keys).not.toContain(curated);
    }
  });

  it('guards every timezone and coordinate write against an ADMIN stamp in the WHERE', async () => {
    const { tx, ops } = createFakeTx([[{ id: 'v-1' }], [], [{ id: 'v-1' }]]);
    await fillVenueGeo(tx, 'v-1', geo, 'TICKETMASTER');

    const writes = venueSets(ops).filter(
      ({ set }) => 'timezone' in set || 'latitude' in set || 'longitude' in set,
    );
    expect(writes).toHaveLength(2);
    for (const { op, set } of writes) {
      const where = whereOf(op, dialect).sql;
      expect(where).toContain(`<> 'ADMIN'`);
      expect(where).toContain('is distinct from');
      if ('timezone' in set) expect(where).toContain(`->> 'timezone'`);
      if ('latitude' in set) {
        expect(where).toContain(`->> 'latitude'`);
        expect(where).toContain(`->> 'longitude'`);
      }
    }
  });

  it('backfills a provider ID only into a column that is currently null', async () => {
    const taken = createFakeTx([
      [],
      [],
      [{ ...reusable, ticketmasterId: 'tm-old', seatgeekId: 'sg-old' }],
    ]);
    await resolveVenue(taken.tx, incomingEvent({ ...both }), 'TICKETMASTER');

    const keys = venueSets(taken.ops).flatMap(({ set }) => Object.keys(set));
    expect(keys).not.toContain('ticketmasterId');
    expect(keys).not.toContain('seatgeekId');
  });
});
