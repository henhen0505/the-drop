import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('../../../../src/dedup/lock', () => ({ acquireDedupLock: vi.fn() }));
vi.mock('../../../../src/dedup/venue-matcher', () => ({ syncVenueTimezoneToEvents: vi.fn() }));

import { db } from '../../../../src/db/client';
import { adminAuditLog } from '../../../../src/db/schema/admin';
import { events } from '../../../../src/db/schema/events';
import { communitySubmissions } from '../../../../src/db/schema/submissions';
import { venues } from '../../../../src/db/schema/venues';
import { acquireDedupLock } from '../../../../src/dedup/lock';
import { syncVenueTimezoneToEvents } from '../../../../src/dedup/venue-matcher';
import {
  createAdminVenue,
  deleteAdminVenue,
  getAdminVenue,
  listAdminVenues,
  updateAdminVenue,
} from '../../../../src/modules/admin/admin-venue.service';
import { ConflictError, NotFoundError, ValidationError } from '../../../../src/utils/errors';
import { decodeCursor, encodeCursor } from '../../../../src/utils/pagination';
import {
  insertsInto,
  installFakeDb,
  selectedKeys,
  stepArg,
  tableOf,
  updatesOf,
  whereOf,
  type RecordedOp,
} from '../../../helpers/fake-db';

const dialect = new PgDialect();
const ADMIN = '99999999-9999-4999-8999-999999999999';
const VENUE_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const TOKEN = '2026-11-10T12:00:00.123456Z';

function venueRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: VENUE_ID,
    name: 'Brooklyn Mirage',
    slug: 'brooklyn-mirage',
    address: null,
    city: 'Brooklyn',
    state: 'NY',
    country: 'US',
    postalCode: null,
    latitude: null,
    longitude: null,
    timezone: null,
    capacity: null,
    venueType: null,
    imageUrl: null,
    typicalAgeRestriction: null,
    typicalBagPolicy: null,
    ticketmasterId: null,
    seatgeekId: null,
    primarySource: 'ADMIN',
    sourceUrl: null,
    lastVerifiedAt: null,
    confidence: 'ADMIN_VERIFIED',
    fieldProvenance: { name: 'ADMIN', city: 'ADMIN' },
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: TOKEN,
    matchesExpected: true,
    ...overrides,
  };
}

interface World {
  /** Row returned by the locked read, the delete read and getAdminVenue. */
  venue: Record<string, unknown> | null;
  /** True when any slug lookup finds a holder. */
  slugTaken: boolean;
  /** Same-city venues the duplicate scan reads. */
  cityVenues: Record<string, unknown>[];
  eventRefs: number;
  submissionRefs: number;
}

function newWorld(overrides: Partial<World> = {}): World {
  return {
    venue: venueRow(),
    slugTaken: false,
    cityVenues: [],
    eventRefs: 0,
    submissionRefs: 0,
    ...overrides,
  };
}

let ops: RecordedOp[];

/** Answers each recorded statement by what it reads, so tests don't depend on statement order. */
function useDb(world: World): void {
  const installed = installFakeDb(db as never, [], (op) => {
    const table = tableOf(op);
    const keys = selectedKeys(op);
    if (op.root === 'insert' && table === venues) return [{ id: VENUE_ID }];
    if (op.root !== 'select') return undefined;
    if (table === venues) {
      if (keys.includes('matchesExpected') || keys.includes('typicalBagPolicy')) {
        return world.venue ? [world.venue] : [];
      }
      if (keys.includes('primarySource')) return world.venue ? [world.venue] : [];
      if (keys.includes('name') && keys.includes('city')) return world.cityVenues;
      return world.slugTaken ? [{ id: OTHER_ID }] : [];
    }
    if (table === events) return [{ value: world.eventRefs }];
    if (table === communitySubmissions) return [{ value: world.submissionRefs }];
    return [];
  });
  ops = installed.ops;
}

const forOf = (op: RecordedOp) => op.steps.find((s) => s.name === 'for')?.args[0];
const lockedRead = () => ops.find((op) => op.root === 'select' && forOf(op) !== undefined);
const setOf = (op: RecordedOp | undefined) =>
  (stepArg(op!, 'set') ?? {}) as Record<string, unknown>;
const setKeys = (op: RecordedOp | undefined) => Object.keys(setOf(op));
const valuesOf = (op: RecordedOp | undefined) =>
  (stepArg(op!, 'values') ?? {}) as Record<string, unknown>;
const matchesExpectedQuery = () => {
  const projection = lockedRead()!.steps[0]!.args[0] as { matchesExpected: never };
  return dialect.sqlToQuery(projection.matchesExpected);
};
const auditDetails = () =>
  valuesOf(insertsInto(ops, adminAuditLog)[0]) as {
    action: string;
    details: Record<string, unknown>;
  };

/** The index in `ops` at the moment a lock or the cascade ran (0 means before any statement). */
let opsAtLock: number | undefined;
let opsAtSync: number | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  opsAtLock = undefined;
  opsAtSync = undefined;
  vi.mocked(acquireDedupLock).mockImplementation(async () => {
    opsAtLock = ops.length;
  });
  vi.mocked(syncVenueTimezoneToEvents).mockImplementation(async () => {
    opsAtSync = ops.length;
    return 3;
  });
});

const wrap = (op: string, cause: object) =>
  new DrizzleQueryError(op, [], Object.assign(new Error('pg'), cause));

describe('createAdminVenue', () => {
  it('takes the dedup lock as the first statement of the transaction', async () => {
    useDb(newWorld());
    await createAdminVenue(ADMIN, { name: 'Brooklyn Mirage', city: 'Brooklyn' });

    expect(acquireDedupLock).toHaveBeenCalledOnce();
    expect(opsAtLock).toBe(0);
  });

  it('stamps ADMIN on name, city and the fields present, with ADMIN source and confidence', async () => {
    useDb(newWorld());
    await createAdminVenue(ADMIN, {
      name: 'Brooklyn Mirage',
      city: 'Brooklyn',
      state: 'NY',
      latitude: 40.7,
      longitude: -73.9,
      timezone: 'America/New_York',
      capacity: 6000,
    });

    expect(valuesOf(insertsInto(ops, venues)[0])).toMatchObject({
      name: 'Brooklyn Mirage',
      slug: 'brooklyn-mirage',
      city: 'Brooklyn',
      state: 'NY',
      country: 'US',
      address: null,
      latitude: 40.7,
      longitude: -73.9,
      timezone: 'America/New_York',
      capacity: 6000,
      primarySource: 'ADMIN',
      confidence: 'ADMIN_VERIFIED',
      fieldProvenance: {
        name: 'ADMIN',
        city: 'ADMIN',
        state: 'ADMIN',
        latitude: 'ADMIN',
        longitude: 'ADMIN',
        timezone: 'ADMIN',
        capacity: 'ADMIN',
      },
    });
  });

  it('stamps nothing for a field the body left out, and nothing for a derived slug or default country', async () => {
    useDb(newWorld());
    await createAdminVenue(ADMIN, { name: 'Brooklyn Mirage', city: 'Brooklyn' });

    const values = valuesOf(insertsInto(ops, venues)[0]);
    expect(values.fieldProvenance).toEqual({ name: 'ADMIN', city: 'ADMIN' });
    expect(values).not.toHaveProperty('ticketmasterId');
    expect(values).not.toHaveProperty('seatgeekId');
  });

  it('stamps an explicit slug and country', async () => {
    useDb(newWorld());
    await createAdminVenue(ADMIN, {
      name: 'Brooklyn Mirage',
      city: 'Toronto',
      slug: 'mirage-to',
      country: 'CA',
    });

    expect(valuesOf(insertsInto(ops, venues)[0])).toMatchObject({
      slug: 'mirage-to',
      country: 'CA',
      fieldProvenance: { name: 'ADMIN', city: 'ADMIN', slug: 'ADMIN', country: 'ADMIN' },
    });
  });

  it('derives the slug from the name, suffixes it on collision, and has a fallback for a non-Latin name', async () => {
    useDb(newWorld());
    await createAdminVenue(ADMIN, { name: 'Brooklyn Mirage', city: 'Brooklyn' });
    expect(valuesOf(insertsInto(ops, venues)[0]).slug).toBe('brooklyn-mirage');

    useDb(newWorld({ slugTaken: true }));
    await createAdminVenue(ADMIN, { name: 'Brooklyn Mirage', city: 'Brooklyn' });
    expect(valuesOf(insertsInto(ops, venues)[0]).slug).toMatch(/^brooklyn-mirage-[a-z0-9]{6}$/);

    useDb(newWorld());
    await createAdminVenue(ADMIN, { name: '東京', city: 'Tokyo' });
    expect(valuesOf(insertsInto(ops, venues)[0]).slug).toMatch(/^venue-[a-z0-9]{6}$/);
  });

  it('409s with details.field slug and the holder when an explicit slug is taken', async () => {
    useDb(newWorld({ slugTaken: true }));

    const err = await createAdminVenue(ADMIN, {
      name: 'Brooklyn Mirage',
      city: 'Brooklyn',
      slug: 'taken',
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ field: 'slug', venueId: OTHER_ID });
    expect(insertsInto(ops, venues)).toHaveLength(0);
  });

  describe('duplicate check', () => {
    const near = { id: OTHER_ID, name: 'The Brooklyn Mirage', city: 'Brooklyn' };

    it('409s DUPLICATE_VENUE with id, name, city and similarity for a venue at or above the reuse threshold', async () => {
      useDb(newWorld({ cityVenues: [near] }));

      const err = await createAdminVenue(ADMIN, {
        name: 'Brooklyn Mirage',
        city: 'Brooklyn',
      }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      const details = (err as ConflictError).details as {
        reason: string;
        matches: Array<{ id: string; name: string; city: string; similarity: number }>;
      };
      expect(details.reason).toBe('DUPLICATE_VENUE');
      expect(details.matches).toHaveLength(1);
      expect(details.matches[0]).toMatchObject({ id: OTHER_ID, name: near.name, city: 'Brooklyn' });
      expect(details.matches[0]!.similarity).toBeGreaterThanOrEqual(0.8);
      expect(details.matches[0]!.similarity).toBeLessThanOrEqual(1);
      expect(insertsInto(ops, venues)).toHaveLength(0);
    });

    it('ignores a loosely similar venue, and confirmDuplicate skips the check', async () => {
      useDb(newWorld({ cityVenues: [{ id: OTHER_ID, name: 'Brooklyn Steel', city: 'Brooklyn' }] }));
      await createAdminVenue(ADMIN, { name: 'Brooklyn Mirage', city: 'Brooklyn' });
      expect(insertsInto(ops, venues)).toHaveLength(1);

      useDb(newWorld({ cityVenues: [near] }));
      await createAdminVenue(ADMIN, {
        name: 'Brooklyn Mirage',
        city: 'Brooklyn',
        confirmDuplicate: true,
      });
      expect(insertsInto(ops, venues)).toHaveLength(1);
    });

    it('reads only venues in the same city, compared case-insensitively', async () => {
      useDb(newWorld());
      await createAdminVenue(ADMIN, { name: 'Brooklyn Mirage', city: 'BROOKLYN' });

      const scan = ops.find(
        (op) => op.root === 'select' && tableOf(op) === venues && selectedKeys(op).includes('city'),
      );
      const where = whereOf(scan, dialect);
      expect(where.sql).toContain('lower(');
      expect(where.params).toContain('brooklyn');
    });
  });

  it('records an audit snapshot of the new venue', async () => {
    useDb(newWorld());
    await createAdminVenue(ADMIN, { name: 'Brooklyn Mirage', city: 'Brooklyn', capacity: 6000 });

    expect(auditDetails()).toMatchObject({
      action: 'create_venue',
      details: {
        name: 'Brooklyn Mirage',
        slug: 'brooklyn-mirage',
        city: 'Brooklyn',
        capacity: 6000,
      },
    });
  });

  describe('database errors, mapped outside the transaction', () => {
    it('maps a 23505 on the slug constraint to a 409 naming slug', async () => {
      useDb(newWorld());
      vi.mocked(db.transaction).mockRejectedValueOnce(
        wrap('insert', { code: '23505', constraint: 'venues_slug_unique' }),
      );

      const err = await createAdminVenue(ADMIN, { name: 'X', city: 'Y' }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toEqual({ field: 'slug' });
    });

    it('rethrows a 23505 from another constraint, a venue external id, and one with no name', async () => {
      useDb(newWorld());
      for (const cause of [
        { code: '23505', constraint: 'admin_audit_log_pkey' },
        { code: '23505', constraint: 'venues_ticketmaster_id_unique' },
        { code: '23505' },
      ]) {
        const err = wrap('insert', cause);
        vi.mocked(db.transaction).mockRejectedValueOnce(err);
        await expect(createAdminVenue(ADMIN, { name: 'X', city: 'Y' })).rejects.toBe(err);
      }
    });

    it('maps a deadlock (40P01) to a retryable 409', async () => {
      useDb(newWorld());
      vi.mocked(db.transaction).mockRejectedValueOnce(wrap('insert', { code: '40P01' }));

      const err = await createAdminVenue(ADMIN, { name: 'X', city: 'Y' }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).message).toMatch(/retry/);
    });
  });
});

describe('updateAdminVenue', () => {
  const patch = (body: Record<string, unknown>) =>
    updateAdminVenue(ADMIN, VENUE_ID, { expectedUpdatedAt: TOKEN, ...body } as never);

  describe('locking', () => {
    it.each([
      ['an address', 'no key update', { address: '1 Main St' }],
      ['a rename', 'no key update', { name: 'Mirage Two' }],
      ['a city change', 'no key update', { city: 'Queens' }],
      ['a timezone', 'no key update', { timezone: 'America/Chicago' }],
      ['a coordinate pair', 'no key update', { latitude: 40.7, longitude: -73.9 }],
      ['a cleared field', 'no key update', { capacity: null }],
      ['a new slug', 'update', { slug: 'mirage-two' }],
      ['the stored slug', 'update', { slug: 'brooklyn-mirage' }],
      ['the slug and a rename', 'update', { slug: 'mirage-two', name: 'Mirage Two' }],
    ])('a body with %s reads the row with lock mode "%s"', async (_label, mode, body) => {
      useDb(newWorld({ venue: venueRow({ capacity: 5 }) }));
      await patch(body);
      expect(forOf(lockedRead()!)).toBe(mode);
    });

    it.each([
      { address: '1 Main St' },
      { name: 'Mirage Two' },
      { slug: 'mirage-two' },
      { name: 'Brooklyn Mirage' }, // no change at all
    ])('takes the dedup lock first when the body is %o', async (body) => {
      useDb(newWorld());
      await patch(body);

      expect(acquireDedupLock).toHaveBeenCalledOnce();
      expect(opsAtLock).toBe(0);
    });

    it('takes the dedup lock even when the venue turns out not to exist or the edit is stale', async () => {
      useDb(newWorld({ venue: null }));
      await patch({ address: 'x' }).catch(() => undefined);
      expect(acquireDedupLock).toHaveBeenCalledOnce();

      vi.clearAllMocks();
      useDb(newWorld({ venue: venueRow({ matchesExpected: false }) }));
      await patch({ address: 'x' }).catch(() => undefined);
      expect(acquireDedupLock).toHaveBeenCalledOnce();
    });
  });

  describe('stale check', () => {
    it('409s STALE with the current updatedAt, and writes nothing', async () => {
      useDb(
        newWorld({
          venue: venueRow({ matchesExpected: false, updatedAt: '2026-11-10T12:00:01.000001Z' }),
        }),
      );

      const err = await patch({ address: 'x' }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toEqual({
        reason: 'STALE',
        updatedAt: '2026-11-10T12:00:01.000001Z',
      });
      expect(updatesOf(ops, venues)).toHaveLength(0);
      expect(insertsInto(ops, adminAuditLog)).toHaveLength(0);
      expect(syncVenueTimezoneToEvents).not.toHaveBeenCalled();
    });

    it('compares in SQL with the token as a parameter, at full precision for a six-digit token', async () => {
      useDb(newWorld());
      await patch({ address: 'x' });

      const query = matchesExpectedQuery();
      expect(query.params).toContain(TOKEN);
      expect(query.sql).not.toContain('date_trunc');
      expect(query.sql).toContain('"updated_at" = $');
    });

    it('compares at millisecond precision for a token with three or fewer fractional digits', async () => {
      useDb(newWorld());
      await updateAdminVenue(ADMIN, VENUE_ID, {
        expectedUpdatedAt: '2026-11-10T12:00:00.123Z',
        address: 'x',
      } as never);

      expect(matchesExpectedQuery().sql).toContain('date_trunc');
    });

    it('404s when the venue does not exist', async () => {
      useDb(newWorld({ venue: null }));
      await expect(patch({ address: 'x' })).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('what is written', () => {
    it('puts only changed columns in SET, and stamps only those fields', async () => {
      useDb(newWorld({ venue: venueRow({ slug: 'brooklyn-mirage', state: 'NY' }) }));

      await patch({
        slug: 'brooklyn-mirage',
        state: 'NY',
        name: 'Brooklyn Mirage',
        address: '1 Main',
      });

      const update = updatesOf(ops, venues)[0];
      expect(setKeys(update).sort()).toEqual(['address', 'fieldProvenance', 'updatedAt']);
      expect(setOf(update).fieldProvenance).toEqual({
        name: 'ADMIN',
        city: 'ADMIN',
        address: 'ADMIN',
      });
    });

    it('never names slug, ticketmasterId or seatgeekId in SET unless slug really changes', async () => {
      useDb(newWorld({ venue: venueRow({ ticketmasterId: 'tm-1', seatgeekId: 'sg-1' }) }));

      await patch({
        slug: 'brooklyn-mirage',
        address: '1 Main',
        ticketmasterId: 'tm-2',
        seatgeekId: 'sg-2',
      });

      const keys = setKeys(updatesOf(ops, venues)[0]);
      expect(keys).not.toContain('slug');
      expect(keys).not.toContain('ticketmasterId');
      expect(keys).not.toContain('seatgeekId');
    });

    it('names slug in SET when it changes, and only then reads with FOR UPDATE', async () => {
      useDb(newWorld());
      await patch({ slug: 'mirage-two' });

      expect(setKeys(updatesOf(ops, venues)[0])).toEqual(expect.arrayContaining(['slug']));
      expect(forOf(lockedRead()!)).toBe('update');
    });

    it('keeps provenance keys the edit did not touch, including a source stamp', async () => {
      useDb(
        newWorld({
          venue: venueRow({
            fieldProvenance: {
              name: 'TICKETMASTER',
              city: 'TICKETMASTER',
              timezone: 'TICKETMASTER',
            },
          }),
        }),
      );

      await patch({ address: '1 Main' });

      expect(setOf(updatesOf(ops, venues)[0]).fieldProvenance).toEqual({
        name: 'TICKETMASTER',
        city: 'TICKETMASTER',
        timezone: 'TICKETMASTER',
        address: 'ADMIN',
      });
    });

    it('overwrites a source stamp with ADMIN on the field the edit changes', async () => {
      useDb(newWorld({ venue: venueRow({ fieldProvenance: { name: 'TICKETMASTER' } }) }));
      await patch({ name: 'Mirage Two' });
      expect(setOf(updatesOf(ops, venues)[0]).fieldProvenance).toEqual({ name: 'ADMIN' });
    });

    it('stamps both coordinates when only one of them changes', async () => {
      useDb(
        newWorld({
          venue: venueRow({
            latitude: 40.7,
            longitude: -73.9,
            fieldProvenance: { latitude: 'TICKETMASTER', longitude: 'TICKETMASTER' },
          }),
        }),
      );

      await patch({ latitude: 40.8 });

      const update = updatesOf(ops, venues)[0];
      expect(setKeys(update)).toContain('latitude');
      expect(setKeys(update)).not.toContain('longitude');
      expect(setOf(update).fieldProvenance).toEqual({ latitude: 'ADMIN', longitude: 'ADMIN' });
    });

    it('stamps ADMIN when a field is cleared, so sync does not refill it', async () => {
      useDb(newWorld({ venue: venueRow({ timezone: 'America/Chicago' }) }));
      await patch({ timezone: null });

      const update = updatesOf(ops, venues)[0];
      expect(setOf(update).timezone).toBeNull();
      expect(setOf(update).fieldProvenance).toMatchObject({ timezone: 'ADMIN' });
    });

    it('writes nothing, audits nothing and does not cascade when the body changes nothing', async () => {
      useDb(newWorld({ venue: venueRow({ timezone: 'America/Chicago' }) }));

      await patch({ name: 'Brooklyn Mirage', timezone: 'America/Chicago', address: null });

      expect(updatesOf(ops, venues)).toHaveLength(0);
      expect(insertsInto(ops, adminAuditLog)).toHaveLength(0);
      expect(syncVenueTimezoneToEvents).not.toHaveBeenCalled();
    });

    it('audits only what changed, with from and to values', async () => {
      useDb(newWorld());
      await patch({ address: '1 Main', name: 'Brooklyn Mirage' });

      expect(auditDetails()).toMatchObject({
        action: 'update_venue',
        details: { changes: { address: { from: null, to: '1 Main' } } },
      });
      expect(Object.keys((auditDetails().details as { changes: object }).changes)).toEqual([
        'address',
      ]);
    });
  });

  describe('timezone cascade', () => {
    it('calls the venue matcher cascade after the UPDATE, in the same transaction, and audits the count', async () => {
      useDb(newWorld({ venue: venueRow({ timezone: 'America/New_York' }) }));

      await patch({ timezone: 'America/Chicago' });

      expect(syncVenueTimezoneToEvents).toHaveBeenCalledOnce();
      const [tx, venueId, timezone] = vi.mocked(syncVenueTimezoneToEvents).mock.calls[0]!;
      expect(venueId).toBe(VENUE_ID);
      expect(timezone).toBe('America/Chicago');
      expect(tx).toBeDefined();

      const updateIndex = ops.findIndex((op) => op.root === 'update' && tableOf(op) === venues);
      const lockIndex = ops.findIndex((op) => op.root === 'select' && forOf(op) !== undefined);
      const auditIndex = ops.findIndex(
        (op) => op.root === 'insert' && tableOf(op) === adminAuditLog,
      );
      expect(lockIndex).toBeLessThan(updateIndex);
      expect(opsAtSync).toBeGreaterThan(updateIndex);
      expect(opsAtSync).toBeLessThanOrEqual(auditIndex);
      expect(auditDetails().details).toMatchObject({ eventTimezonesUpdated: 3 });
    });

    it('does not cascade when the timezone is unchanged, cleared, or not in the body', async () => {
      useDb(newWorld({ venue: venueRow({ timezone: 'America/Chicago' }) }));
      await patch({ timezone: 'America/Chicago', address: 'x' });
      await patch({ timezone: null });
      await patch({ address: 'y' });

      expect(syncVenueTimezoneToEvents).not.toHaveBeenCalled();
      expect(auditDetails().details).not.toHaveProperty('eventTimezonesUpdated');
    });

    it('does not cascade when the transaction fails before the write', async () => {
      useDb(newWorld({ venue: venueRow({ timezone: 'America/New_York' }), slugTaken: true }));
      await patch({ timezone: 'America/Chicago', slug: 'taken' }).catch(() => undefined);
      expect(syncVenueTimezoneToEvents).not.toHaveBeenCalled();
    });
  });

  describe('coordinates against the stored row', () => {
    it('400s when only one coordinate is sent and the venue has none stored', async () => {
      useDb(newWorld());

      const err = await patch({ latitude: 40.7 }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).details).toMatchObject({ field: 'longitude' });
      expect(updatesOf(ops, venues)).toHaveLength(0);
    });

    it('400s when one coordinate is cleared and the other is stored', async () => {
      useDb(newWorld({ venue: venueRow({ latitude: 40.7, longitude: -73.9 }) }));
      await expect(patch({ latitude: null })).rejects.toBeInstanceOf(ValidationError);
    });

    it('accepts one coordinate when the other is stored, and both cleared together', async () => {
      useDb(newWorld({ venue: venueRow({ latitude: 40.7, longitude: -73.9 }) }));
      await patch({ longitude: -74 });
      expect(updatesOf(ops, venues)).toHaveLength(1);

      useDb(newWorld({ venue: venueRow({ latitude: 40.7, longitude: -73.9 }) }));
      await patch({ latitude: null, longitude: null });
      expect(setOf(updatesOf(ops, venues)[0])).toMatchObject({ latitude: null, longitude: null });
    });

    it('accepts a new pair on a venue with none', async () => {
      useDb(newWorld());
      await patch({ latitude: 40.7, longitude: -73.9 });
      expect(setOf(updatesOf(ops, venues)[0])).toMatchObject({ latitude: 40.7, longitude: -73.9 });
    });
  });

  describe('conflicts', () => {
    it('409s when a changed slug is held by another venue, and does not look for an unchanged one', async () => {
      useDb(newWorld({ slugTaken: true }));
      const err = await patch({ slug: 'taken' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toEqual({ field: 'slug', venueId: OTHER_ID });
      expect(updatesOf(ops, venues)).toHaveLength(0);

      useDb(newWorld({ slugTaken: true }));
      await patch({ slug: 'brooklyn-mirage', address: 'x' });
      expect(updatesOf(ops, venues)).toHaveLength(1);
    });

    describe('duplicate check on rename and city change', () => {
      const near = { id: OTHER_ID, name: 'The Brooklyn Mirage', city: 'Queens' };

      it('409s DUPLICATE_VENUE on a rename into a near-duplicate, and confirmDuplicate skips it', async () => {
        useDb(
          newWorld({
            venue: venueRow({ name: 'Mirage Old', city: 'Queens' }),
            cityVenues: [near],
          }),
        );
        const err = await patch({ name: 'Brooklyn Mirage' }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ConflictError);
        expect((err as ConflictError).details).toMatchObject({
          reason: 'DUPLICATE_VENUE',
          matches: [{ id: OTHER_ID, name: near.name, city: 'Queens' }],
        });

        useDb(
          newWorld({
            venue: venueRow({ name: 'Mirage Old', city: 'Queens' }),
            cityVenues: [near],
          }),
        );
        await patch({ name: 'Brooklyn Mirage', confirmDuplicate: true });
        expect(updatesOf(ops, venues)).toHaveLength(1);
      });

      it('checks the new city with the stored name on a city change, excluding the venue itself', async () => {
        useDb(newWorld({ cityVenues: [near] }));

        const err = await patch({ city: 'Queens' }).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(ConflictError);
        const scan = ops.find(
          (op) =>
            op.root === 'select' &&
            tableOf(op) === venues &&
            selectedKeys(op).includes('city') &&
            !selectedKeys(op).includes('matchesExpected'),
        );
        const where = whereOf(scan, dialect);
        expect(where.params).toEqual(expect.arrayContaining(['queens', VENUE_ID]));
      });

      it('does not run the check when neither name nor city changes', async () => {
        useDb(newWorld({ cityVenues: [near] }));
        await patch({ address: 'x', name: 'Brooklyn Mirage', city: 'Brooklyn' });
        expect(updatesOf(ops, venues)).toHaveLength(1);
      });
    });

    it.each(['22007', '22008', '22009'])(
      'maps SQLSTATE %s from the token cast to a 400',
      async (code) => {
        useDb(newWorld());
        vi.mocked(db.transaction).mockRejectedValueOnce(wrap('select', { code }));

        const err = await patch({ address: 'x' }).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(ValidationError);
        expect((err as ValidationError).details).toEqual({ field: 'expectedUpdatedAt' });
      },
    );

    it('maps a slug 23505 to a field 409, rethrows other constraints, and maps a deadlock to a retryable 409', async () => {
      useDb(newWorld());

      vi.mocked(db.transaction).mockRejectedValueOnce(
        wrap('update', { code: '23505', constraint: 'venues_slug_unique' }),
      );
      const unique = await patch({ address: 'x' }).catch((e: unknown) => e);
      expect((unique as ConflictError).details).toEqual({ field: 'slug' });

      const other = wrap('update', { code: '23505', constraint: 'venues_seatgeek_id_unique' });
      vi.mocked(db.transaction).mockRejectedValueOnce(other);
      await expect(patch({ address: 'x' })).rejects.toBe(other);

      vi.mocked(db.transaction).mockRejectedValueOnce(wrap('update', { code: '40P01' }));
      const deadlock = await patch({ address: 'x' }).catch((e: unknown) => e);
      expect(deadlock).toBeInstanceOf(ConflictError);
      expect((deadlock as ConflictError).message).toMatch(/retry/);
    });
  });
});

describe('deleteAdminVenue', () => {
  it('takes the dedup lock first, then locks the row FOR UPDATE before counting references', async () => {
    useDb(newWorld());
    await deleteAdminVenue(ADMIN, VENUE_ID);

    expect(opsAtLock).toBe(0);
    const lockIndex = ops.findIndex((op) => op.root === 'select' && forOf(op) === 'update');
    const countIndexes = ops.flatMap((op, i) =>
      op.root === 'select' && [events, communitySubmissions].includes(tableOf(op) as never)
        ? [i]
        : [],
    );
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(countIndexes).toHaveLength(2);
    expect(lockIndex).toBeLessThan(Math.min(...countIndexes));
  });

  it('409s with both counts and deletes nothing when the venue is referenced', async () => {
    useDb(newWorld({ eventRefs: 2, submissionRefs: 5 }));

    const err = await deleteAdminVenue(ADMIN, VENUE_ID).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ eventCount: 2, submissionCount: 5 });
    expect(ops.filter((op) => op.root === 'delete')).toHaveLength(0);
    expect(insertsInto(ops, adminAuditLog)).toHaveLength(0);
  });

  it('409s when only submissions reference it, and when only events do', async () => {
    useDb(newWorld({ submissionRefs: 1 }));
    const bySubmission = await deleteAdminVenue(ADMIN, VENUE_ID).catch((e: unknown) => e);
    expect((bySubmission as ConflictError).details).toEqual({ eventCount: 0, submissionCount: 1 });

    useDb(newWorld({ eventRefs: 1 }));
    const byEvent = await deleteAdminVenue(ADMIN, VENUE_ID).catch((e: unknown) => e);
    expect((byEvent as ConflictError).details).toEqual({ eventCount: 1, submissionCount: 0 });
  });

  it('counts events of any status', async () => {
    useDb(newWorld());
    await deleteAdminVenue(ADMIN, VENUE_ID);

    const eventCount = ops.find((op) => op.root === 'select' && tableOf(op) === events);
    expect(whereOf(eventCount, dialect).sql).not.toContain('status');
  });

  it('deletes and records a snapshot of the venue', async () => {
    useDb(newWorld({ venue: venueRow({ ticketmasterId: 'tm-1' }) }));

    await deleteAdminVenue(ADMIN, VENUE_ID);

    expect(ops.filter((op) => op.root === 'delete' && tableOf(op) === venues)).toHaveLength(1);
    expect(auditDetails()).toMatchObject({
      action: 'delete_venue',
      details: {
        name: 'Brooklyn Mirage',
        slug: 'brooklyn-mirage',
        city: 'Brooklyn',
        ticketmasterId: 'tm-1',
        seatgeekId: null,
        primarySource: 'ADMIN',
      },
    });
  });

  it('404s for an unknown venue, and maps a deadlock to a retryable 409', async () => {
    useDb(newWorld({ venue: null }));
    await expect(deleteAdminVenue(ADMIN, VENUE_ID)).rejects.toBeInstanceOf(NotFoundError);

    vi.mocked(db.transaction).mockRejectedValueOnce(wrap('delete', { code: '40P01' }));
    const err = await deleteAdminVenue(ADMIN, VENUE_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).message).toMatch(/retry/);
  });
});

describe('reads', () => {
  it('getAdminVenue returns lockedFields from ADMIN keys only, the three counts, and the microsecond updatedAt', async () => {
    useDb(
      newWorld({
        venue: venueRow({
          fieldProvenance: {
            name: 'ADMIN',
            city: 'TICKETMASTER',
            timezone: 'ADMIN',
            bogus: 'ADMIN',
          },
        }),
        eventRefs: 4,
        submissionRefs: 2,
      }),
    );

    const detail = await getAdminVenue(VENUE_ID);

    expect(detail.lockedFields).toEqual(['name', 'timezone']);
    expect(detail).toMatchObject({ eventCount: 4, submissionCount: 2, updatedAt: TOKEN });
    expect(detail).not.toHaveProperty('matchesExpected');
    expect(detail).not.toHaveProperty('searchVector');
  });

  it('getAdminVenue 404s for an unknown id', async () => {
    useDb(newWorld({ venue: null }));
    await expect(getAdminVenue(VENUE_ID)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('listAdminVenues maps lockedFields and pages with a name/id cursor', async () => {
    const rows = [1, 2, 3].map((n) => ({
      id: `00000000-0000-4000-8000-00000000000${n}`,
      name: `Venue ${n}`,
      slug: `venue-${n}`,
      city: 'Brooklyn',
      state: 'NY',
      country: 'US',
      ticketmasterId: null,
      seatgeekId: null,
      latitude: null,
      longitude: null,
      timezone: null,
      primarySource: 'ADMIN',
      confidence: 'ADMIN_VERIFIED',
      eventCount: 0,
      fieldProvenance: n === 1 ? { name: 'ADMIN' } : {},
      updatedAt: TOKEN,
    }));
    installFakeDb(db as never, [rows]);

    const result = await listAdminVenues({ limit: 2 });

    expect(result.data).toHaveLength(2);
    expect(result.data[0]?.lockedFields).toEqual(['name']);
    expect(result.data[1]?.lockedFields).toEqual([]);
    expect(result.data[0]).not.toHaveProperty('fieldProvenance');
    expect(decodeCursor(result.cursor!)).toEqual({ name: 'Venue 2', id: rows[1]!.id });
  });

  it('listAdminVenues rejects a cursor whose id is not a uuid', async () => {
    installFakeDb(db as never, [[]]);
    const cursor = encodeCursor({ name: 'x', id: "1'; drop table venues" });
    await expect(listAdminVenues({ cursor })).rejects.toBeInstanceOf(ValidationError);
  });

  it('listAdminVenues turns missing=coordinates and missing=timezone into null filters', async () => {
    const installed = installFakeDb(db as never, [[]]);
    await listAdminVenues({ missing: 'coordinates' });
    const coordinates = whereOf(
      installed.ops.find((op) => op.root === 'select'),
      dialect,
    );
    expect(coordinates.sql).toContain('"latitude" is null');
    expect(coordinates.sql).toContain('"longitude" is null');

    const again = installFakeDb(db as never, [[]]);
    await listAdminVenues({ missing: 'timezone' });
    expect(
      whereOf(
        again.ops.find((op) => op.root === 'select'),
        dialect,
      ).sql,
    ).toContain('"timezone" is null');
  });
});
