import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('../../../../src/dedup/lock', () => ({ acquireDedupLock: vi.fn() }));

import { db } from '../../../../src/db/client';
import { acquireDedupLock } from '../../../../src/dedup/lock';
import { adminAuditLog } from '../../../../src/db/schema/admin';
import { artists } from '../../../../src/db/schema/artists';
import { eventSources, incomingEvents } from '../../../../src/db/schema/event-sources';
import { eventArtists, eventGenres, events } from '../../../../src/db/schema/events';
import { genres } from '../../../../src/db/schema/genres';
import { eventReports } from '../../../../src/db/schema/reports';
import { communitySubmissions } from '../../../../src/db/schema/submissions';
import { venues } from '../../../../src/db/schema/venues';
import {
  createAdminEvent,
  deleteAdminEvent,
  getAdminEvent,
  listAdminEvents,
  updateAdminEvent,
} from '../../../../src/modules/admin/admin-event.service';
import type {
  CreateAdminEventInput,
  UpdateAdminEventInput,
} from '../../../../src/modules/admin/admin-event.validation';
import { ConflictError, NotFoundError, ValidationError } from '../../../../src/utils/errors';
import { decodeCursor, encodeCursor } from '../../../../src/utils/pagination';
import {
  installFakeDb,
  selectedKeys,
  stepArg,
  tableOf,
  whereOf,
  type OpResolver,
  type RecordedOp,
} from '../../../helpers/fake-db';

const dialect = new PgDialect();
const ADMIN = 'admin-1';
const EVENT_ID = '33333333-3333-4333-8333-333333333333';
const NEW_ID = '44444444-4444-4444-8444-444444444444';
const VENUE_ID = '22222222-2222-4222-8222-222222222222';
const A1 = '00000000-0000-4000-8000-0000000000a1';
const A2 = '00000000-0000-4000-8000-0000000000a2';
const G1 = '00000000-0000-4000-8000-0000000000b1';
const G2 = '00000000-0000-4000-8000-0000000000b2';

function eventRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EVENT_ID,
    title: 'Knock2 at Brooklyn Mirage',
    slug: 'knock2-at-brooklyn-mirage-2026-10-17',
    description: null,
    imageUrl: null,
    startsAt: new Date('2026-10-17T22:00:00Z'),
    endsAt: null,
    timezone: 'America/New_York',
    venueId: null,
    status: 'PUBLISHED',
    ageRestriction: null,
    doorTime: null,
    reentryPolicy: null,
    bagPolicy: null,
    prohibitedItems: null,
    dressCode: null,
    primarySource: 'TICKETMASTER',
    sourceUrl: null,
    lastVerifiedAt: null,
    confidence: 'TRUSTED_SOURCE',
    fieldProvenance: { title: 'TICKETMASTER', startsAt: 'TICKETMASTER' },
    minPriceCents: null,
    artistCount: 0,
    createdAt: new Date('2026-09-01T00:00:00Z'),
    updatedAt: new Date('2026-09-01T00:00:00Z'),
    ...overrides,
  };
}

interface World {
  event?: Record<string, unknown> | null;
  listRows?: Record<string, unknown>[];
  slugTaken?: boolean;
  venueExists?: boolean;
  knownArtistIds?: string[];
  knownGenreIds?: string[];
  currentArtistIds?: string[];
  currentGenreIds?: string[];
  sources?: Record<string, unknown>[];
  // How many records of each kind point at the event (what the three delete-time counts return).
  ingested?: number;
  submitted?: number;
  reported?: number;
  detailVenue?: Record<string, unknown>;
  venueTimezone?: string | null;
}

/** Answers each query by the table it touches, so the tests don't depend on how many queries run in what order. */
function world(w: World): OpResolver {
  return (op) => {
    const table = tableOf(op);
    const keys = selectedKeys(op);

    if (op.root === 'insert' && table === events) return [{ id: NEW_ID }];
    if (op.root !== 'select') return undefined;

    if (table === events) {
      if (keys.includes('event')) {
        return w.event
          ? [
              {
                event: w.event,
                venueId: null,
                venueName: null,
                venueSlug: null,
                venueCity: null,
                venueState: null,
                ...w.detailVenue,
              },
            ]
          : [];
      }
      if (keys.includes('artistCount')) return w.listRows ?? [];
      if (keys.length === 0) return w.event ? [w.event] : [];
      if (keys.includes('status'))
        return w.event ? [{ id: EVENT_ID, title: w.event.title, status: w.event.status }] : [];
      return w.slugTaken ? [{ id: 'taken' }] : [];
    }
    if (table === venues)
      return w.venueExists ? [{ id: VENUE_ID, timezone: w.venueTimezone ?? null }] : [];
    if (table === artists) return (w.knownArtistIds ?? []).map((id) => ({ id }));
    if (table === genres) return (w.knownGenreIds ?? []).map((id) => ({ id }));
    if (table === eventArtists)
      return keys.includes('artistId')
        ? (w.currentArtistIds ?? []).map((artistId) => ({ artistId }))
        : [];
    if (table === eventGenres)
      return keys.includes('genreId')
        ? (w.currentGenreIds ?? []).map((genreId) => ({ genreId }))
        : [];
    if (table === eventSources) return w.sources ?? [];
    if (table === incomingEvents) return [{ total: w.ingested ?? 0 }];
    if (table === communitySubmissions) return [{ total: w.submitted ?? 0 }];
    if (table === eventReports) return [{ total: w.reported ?? 0 }];
    return undefined;
  };
}

let ops: RecordedOp[] = [];

function useWorld(w: World): void {
  ops = installFakeDb(db as never, [], world(w)).ops;
}

function writes(root: 'insert' | 'update' | 'delete', table: unknown): RecordedOp[] {
  return ops.filter((op) => op.root === root && op.steps[0]?.args[0] === table);
}

function valuesOf(op: RecordedOp | undefined): Record<string, unknown> {
  return stepArg(op!, 'values') as Record<string, unknown>;
}

function setOf(op: RecordedOp | undefined): Record<string, unknown> {
  return stepArg(op!, 'set') as Record<string, unknown>;
}

function auditValues(): Record<string, unknown> {
  return valuesOf(writes('insert', adminAuditLog)[0]);
}

function createInput(overrides: Partial<CreateAdminEventInput> = {}): CreateAdminEventInput {
  return {
    title: 'Knock2 Live',
    startsAt: new Date('2026-10-17T22:00:00Z'),
    artistIds: [],
    genreIds: [],
    status: 'PUBLISHED',
    ...overrides,
  };
}

describe('createAdminEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates an admin-sourced, admin-verified event with provenance on the fields the admin set', async () => {
    useWorld({ event: eventRow({ id: NEW_ID }) });

    const result = await createAdminEvent(ADMIN, createInput());

    const values = valuesOf(writes('insert', events)[0]);
    expect(values).toMatchObject({
      title: 'Knock2 Live',
      slug: 'knock2-live-2026-10-17',
      startsAt: new Date('2026-10-17T22:00:00Z'),
      endsAt: null,
      venueId: null,
      status: 'PUBLISHED',
      primarySource: 'ADMIN',
      confidence: 'ADMIN_VERIFIED',
      fieldProvenance: { title: 'ADMIN', startsAt: 'ADMIN' },
    });
    expect(values.lastVerifiedAt).toBeInstanceOf(Date);
    expect(values).not.toHaveProperty('timezone');
    expect(result.id).toBe(NEW_ID);
  });

  it('stamps provenance for every optional field it was given, and honors an explicit time zone and DRAFT status', async () => {
    useWorld({ event: eventRow({ id: NEW_ID }), venueExists: true });

    await createAdminEvent(
      ADMIN,
      createInput({
        venueId: VENUE_ID,
        endsAt: new Date('2026-10-18T04:00:00Z'),
        description: 'All night.',
        imageUrl: 'https://example.com/poster.jpg',
        timezone: 'America/Chicago',
        ageRestriction: '21+',
        doorTime: '21:00',
        status: 'DRAFT',
      }),
    );

    const values = valuesOf(writes('insert', events)[0]);
    expect(values).toMatchObject({
      venueId: VENUE_ID,
      timezone: 'America/Chicago',
      ageRestriction: '21+',
      doorTime: '21:00',
      status: 'DRAFT',
      fieldProvenance: {
        title: 'ADMIN',
        startsAt: 'ADMIN',
        endsAt: 'ADMIN',
        description: 'ADMIN',
        imageUrl: 'ADMIN',
        venueId: 'ADMIN',
      },
    });
  });

  it('stamps an explicit timezone ADMIN', async () => {
    useWorld({ event: eventRow({ id: NEW_ID }) });

    await createAdminEvent(ADMIN, createInput({ timezone: 'America/Chicago' }));

    expect(valuesOf(writes('insert', events)[0])).toMatchObject({
      timezone: 'America/Chicago',
      fieldProvenance: { timezone: 'ADMIN' },
    });
  });

  it('derives the timezone from the venue when omitted, unstamped', async () => {
    useWorld({
      event: eventRow({ id: NEW_ID }),
      venueExists: true,
      venueTimezone: 'America/Denver',
    });

    await createAdminEvent(ADMIN, createInput({ venueId: VENUE_ID }));

    const values = valuesOf(writes('insert', events)[0]);
    expect(values).toMatchObject({ timezone: 'America/Denver' });
    expect(values.fieldProvenance).not.toHaveProperty('timezone');
  });

  it('uses the column default, unstamped, when the venue has no timezone', async () => {
    useWorld({ event: eventRow({ id: NEW_ID }), venueExists: true, venueTimezone: null });

    await createAdminEvent(ADMIN, createInput({ venueId: VENUE_ID }));

    const values = valuesOf(writes('insert', events)[0]);
    expect(values).not.toHaveProperty('timezone');
    expect(values.fieldProvenance).not.toHaveProperty('timezone');
  });

  it('adds the lineup in billing order with the first artist as headliner, and sets the artist count', async () => {
    useWorld({ event: eventRow({ id: NEW_ID }), knownArtistIds: [A1, A2] });

    await createAdminEvent(ADMIN, createInput({ artistIds: [A2, A1] }));

    const lineup = writes('insert', eventArtists)[0]?.steps.find((s) => s.name === 'values')
      ?.args[0];
    expect(lineup).toEqual([
      { eventId: NEW_ID, artistId: A2, isHeadliner: true, sortOrder: 0 },
      { eventId: NEW_ID, artistId: A1, isHeadliner: false, sortOrder: 1 },
    ]);
    const counts = writes('update', events).map((op) => setOf(op));
    expect(counts).toContainEqual({ artistCount: 2 });
  });

  it('links the genres', async () => {
    useWorld({ event: eventRow({ id: NEW_ID }), knownGenreIds: [G1, G2] });

    await createAdminEvent(ADMIN, createInput({ genreIds: [G1, G2] }));

    const links = writes('insert', eventGenres)[0]?.steps.find((s) => s.name === 'values')?.args[0];
    expect(links).toEqual([
      { eventId: NEW_ID, genreId: G1 },
      { eventId: NEW_ID, genreId: G2 },
    ]);
  });

  it('appends a suffix when the natural slug is already taken', async () => {
    useWorld({ event: eventRow({ id: NEW_ID }), slugTaken: true });

    await createAdminEvent(ADMIN, createInput());

    const slug = valuesOf(writes('insert', events)[0]).slug as string;
    expect(slug).not.toBe('knock2-live-2026-10-17');
    expect(slug.startsWith('knock2-live-2026-10-17-')).toBe(true);
  });

  it('writes an audit entry', async () => {
    useWorld({ event: eventRow({ id: NEW_ID }) });

    await createAdminEvent(ADMIN, createInput({ status: 'DRAFT' }));

    expect(auditValues()).toMatchObject({
      adminId: ADMIN,
      action: 'create_event',
      targetType: 'event',
      targetId: NEW_ID,
      details: { title: 'Knock2 Live', status: 'DRAFT' },
    });
  });

  it('rejects an unknown venue, artist or genre before inserting anything', async () => {
    useWorld({ venueExists: false });
    await expect(
      createAdminEvent(ADMIN, createInput({ venueId: VENUE_ID })),
    ).rejects.toBeInstanceOf(ValidationError);

    useWorld({ knownArtistIds: [A1] });
    await expect(
      createAdminEvent(ADMIN, createInput({ artistIds: [A1, A2] })),
    ).rejects.toMatchObject({
      message: 'Unknown artist IDs',
      details: { field: 'artistIds', missing: [A2] },
    });

    useWorld({ knownGenreIds: [] });
    await expect(createAdminEvent(ADMIN, createInput({ genreIds: [G1] }))).rejects.toMatchObject({
      details: { field: 'genreIds', missing: [G1] },
    });
    expect(writes('insert', events)).toHaveLength(0);
  });
});

describe('updateAdminEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const LOADED_AT = new Date('2026-09-01T00:00:00Z');

  function update(
    input: Omit<UpdateAdminEventInput, 'expectedUpdatedAt'> & { expectedUpdatedAt?: Date },
  ): Promise<unknown> {
    return updateAdminEvent(ADMIN, EVENT_ID, { expectedUpdatedAt: LOADED_AT, ...input });
  }

  it('404s for an unknown event', async () => {
    useWorld({ event: null });

    await expect(update({ title: 'New' })).rejects.toBeInstanceOf(NotFoundError);
  });

  it('reads the row FOR NO KEY UPDATE, before anything else', async () => {
    useWorld({ event: eventRow() });

    await update({ title: 'New' });

    const read = ops.find((op) => tableOf(op) === events);
    expect(read?.steps.find((s) => s.name === 'for')?.args).toEqual(['no key update']);
    expect(ops.indexOf(read!)).toBe(0);
  });

  it('409s STALE when the row changed since it was loaded: no write, no audit entry', async () => {
    useWorld({ event: eventRow({ updatedAt: new Date('2026-09-02T00:00:00.123Z') }) });

    await expect(update({ title: 'New' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT',
      details: { reason: 'STALE', updatedAt: '2026-09-02T00:00:00.123Z' },
    });
    expect(writes('update', events)).toHaveLength(0);
    expect(writes('insert', adminAuditLog)).toHaveLength(0);
    expect(writes('delete', eventArtists)).toHaveLength(0);
  });

  it('compares instants: a distinct Date object with the same time is not stale', async () => {
    useWorld({ event: eventRow() });

    await update({ title: 'New', expectedUpdatedAt: new Date(LOADED_AT.getTime()) });

    expect(writes('update', events)).toHaveLength(1);
  });

  it('is stale by a single millisecond', async () => {
    useWorld({ event: eventRow() });

    await expect(
      update({ title: 'New', expectedUpdatedAt: new Date(LOADED_AT.getTime() - 1) }),
    ).rejects.toMatchObject({ details: { reason: 'STALE' } });
  });

  it('checks staleness before validating references', async () => {
    useWorld({ event: eventRow({ updatedAt: new Date('2026-09-02T00:00:00Z') }) });

    await expect(update({ venueId: VENUE_ID })).rejects.toMatchObject({
      details: { reason: 'STALE' },
    });
    expect(ops.some((op) => tableOf(op) === venues)).toBe(false);
  });

  it('stamps an admin timezone change ADMIN', async () => {
    useWorld({ event: eventRow() });

    await update({ timezone: 'America/Chicago' });

    const set = setOf(writes('update', events)[0]);
    expect(set).toMatchObject({
      timezone: 'America/Chicago',
      fieldProvenance: { timezone: 'ADMIN' },
    });
    expect(auditValues()).toMatchObject({
      details: {
        changes: { timezone: { from: 'America/New_York', to: 'America/Chicago' } },
      },
    });
  });

  it('takes the new venue timezone, unstamped, when the venue changes and the timezone is unclaimed', async () => {
    useWorld({ event: eventRow(), venueExists: true, venueTimezone: 'America/Denver' });

    await update({ venueId: VENUE_ID });

    const set = setOf(writes('update', events)[0]);
    expect(set).toMatchObject({ venueId: VENUE_ID, timezone: 'America/Denver' });
    expect(set.fieldProvenance).toEqual({
      title: 'TICKETMASTER',
      startsAt: 'TICKETMASTER',
      venueId: 'ADMIN',
    });
  });

  it('keeps an admin-owned or sync-claimed timezone when the venue changes', async () => {
    for (const owner of ['ADMIN', 'TICKETMASTER']) {
      useWorld({
        event: eventRow({ fieldProvenance: { timezone: owner } }),
        venueExists: true,
        venueTimezone: 'America/Denver',
      });

      await update({ venueId: VENUE_ID });

      expect(setOf(writes('update', events)[0])).not.toHaveProperty('timezone');
    }
  });

  it('leaves the timezone alone when the new venue has none, or the venue is detached or unchanged', async () => {
    useWorld({ event: eventRow(), venueExists: true, venueTimezone: null });
    await update({ venueId: VENUE_ID });
    expect(setOf(writes('update', events)[0])).not.toHaveProperty('timezone');

    useWorld({ event: eventRow({ venueId: VENUE_ID }) });
    await update({ venueId: null });
    expect(setOf(writes('update', events)[0])).not.toHaveProperty('timezone');

    useWorld({
      event: eventRow({ venueId: VENUE_ID }),
      venueExists: true,
      venueTimezone: 'America/Denver',
    });
    await update({ venueId: VENUE_ID, title: 'Renamed' });
    expect(setOf(writes('update', events)[0])).not.toHaveProperty('timezone');
  });

  it('an explicit timezone wins over the venue-derived one and is stamped', async () => {
    useWorld({ event: eventRow(), venueExists: true, venueTimezone: 'America/Denver' });

    await update({ venueId: VENUE_ID, timezone: 'America/Los_Angeles' });

    const set = setOf(writes('update', events)[0]);
    expect(set).toMatchObject({ timezone: 'America/Los_Angeles' });
    expect(set.fieldProvenance).toMatchObject({ timezone: 'ADMIN' });
  });

  it('does nothing, and logs nothing, when the request changes nothing', async () => {
    useWorld({ event: eventRow() });

    await update({
      title: 'Knock2 at Brooklyn Mirage',
      startsAt: new Date('2026-10-17T22:00:00Z'),
      endsAt: null,
    });

    expect(writes('update', events)).toHaveLength(0);
    expect(writes('insert', adminAuditLog)).toHaveLength(0);
  });

  it('applies changed fields, stamps them ADMIN in provenance, and records before/after in the audit log', async () => {
    useWorld({ event: eventRow() });

    await update({ title: 'Knock2 Live at the Mirage', description: 'Bass all night.' });

    const set = setOf(writes('update', events)[0]);
    expect(set).toMatchObject({
      title: 'Knock2 Live at the Mirage',
      description: 'Bass all night.',
      fieldProvenance: { title: 'ADMIN', startsAt: 'TICKETMASTER', description: 'ADMIN' },
    });
    expect(set.lastVerifiedAt).toBeInstanceOf(Date);
    expect(auditValues()).toMatchObject({
      action: 'update_event',
      targetId: EVENT_ID,
      details: {
        changes: {
          title: { from: 'Knock2 at Brooklyn Mirage', to: 'Knock2 Live at the Mirage' },
          description: { from: null, to: 'Bass all night.' },
        },
      },
    });
  });

  it('only sends the changed columns and leaves the slug alone when the title changes', async () => {
    useWorld({ event: eventRow() });

    await update({ title: 'Renamed', doorTime: '21:00' });

    const set = setOf(writes('update', events)[0]);
    expect(set).toHaveProperty('title');
    expect(set).toHaveProperty('doorTime', '21:00');
    expect(set).not.toHaveProperty('slug');
    expect(set).not.toHaveProperty('description');
  });

  it('protects only the tracked fields: an untracked field or a status change is not stamped in provenance', async () => {
    useWorld({ event: eventRow() });

    await update({ ageRestriction: '18+', status: 'CANCELLED' });

    const set = setOf(writes('update', events)[0]);
    expect(set).toMatchObject({ ageRestriction: '18+', status: 'CANCELLED' });
    expect(set.fieldProvenance).toEqual({ title: 'TICKETMASTER', startsAt: 'TICKETMASTER' });
  });

  it('clears a field when sent null', async () => {
    useWorld({
      event: eventRow({
        description: 'Old text',
        fieldProvenance: { description: 'TICKETMASTER' },
      }),
    });

    await update({ description: null });

    const set = setOf(writes('update', events)[0]);
    expect(set).toHaveProperty('description', null);
    expect(set.fieldProvenance).toMatchObject({ description: 'ADMIN' });
  });

  it('can detach the venue without checking it exists, but checks a new one does', async () => {
    useWorld({ event: eventRow({ venueId: VENUE_ID }) });
    await update({ venueId: null });
    expect(setOf(writes('update', events)[0])).toHaveProperty('venueId', null);

    useWorld({ event: eventRow(), venueExists: false });
    await expect(update({ venueId: VENUE_ID })).rejects.toBeInstanceOf(ValidationError);
    expect(writes('update', events)).toHaveLength(0);
  });

  it('rejects an end time at or before the resulting start time, using the stored value for whichever is not sent', async () => {
    useWorld({ event: eventRow({ endsAt: new Date('2026-10-18T04:00:00Z') }) });
    await expect(update({ startsAt: new Date('2026-10-18T05:00:00Z') })).rejects.toBeInstanceOf(
      ValidationError,
    );

    useWorld({ event: eventRow() });
    await expect(update({ endsAt: new Date('2026-10-17T21:00:00Z') })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(writes('update', events)).toHaveLength(0);
  });

  it('replaces the lineup when its order or membership changes, and updates the count', async () => {
    useWorld({ event: eventRow(), knownArtistIds: [A1, A2], currentArtistIds: [A1] });

    await update({ artistIds: [A2, A1] });

    expect(writes('delete', eventArtists)).toHaveLength(1);
    const lineup = writes('insert', eventArtists)[0]?.steps.find((s) => s.name === 'values')
      ?.args[0];
    expect(lineup).toEqual([
      { eventId: EVENT_ID, artistId: A2, isHeadliner: true, sortOrder: 0 },
      { eventId: EVENT_ID, artistId: A1, isHeadliner: false, sortOrder: 1 },
    ]);
    expect(writes('update', events).map((op) => setOf(op))).toContainEqual({ artistCount: 2 });
    expect(auditValues()).toMatchObject({
      details: expect.objectContaining({ artistIds: [A2, A1] }),
    });
  });

  it('leaves the lineup alone when the same artists are sent in the same order', async () => {
    useWorld({ event: eventRow(), knownArtistIds: [A1, A2], currentArtistIds: [A1, A2] });

    await update({ artistIds: [A1, A2] });

    expect(writes('delete', eventArtists)).toHaveLength(0);
    expect(writes('insert', adminAuditLog)).toHaveLength(0);
  });

  it('clears the lineup for an empty list', async () => {
    useWorld({ event: eventRow(), currentArtistIds: [A1] });

    await update({ artistIds: [] });

    expect(writes('delete', eventArtists)).toHaveLength(1);
    expect(writes('insert', eventArtists)).toHaveLength(0);
    expect(writes('update', events).map((op) => setOf(op))).toContainEqual({ artistCount: 0 });
  });

  it('replaces genres only when the set differs, ignoring order', async () => {
    useWorld({ event: eventRow(), knownGenreIds: [G1, G2], currentGenreIds: [G1, G2] });
    await update({ genreIds: [G2, G1] });
    expect(writes('delete', eventGenres)).toHaveLength(0);

    useWorld({ event: eventRow(), knownGenreIds: [G1, G2], currentGenreIds: [G1] });
    await update({ genreIds: [G1, G2] });
    expect(writes('delete', eventGenres)).toHaveLength(1);
    expect(writes('insert', eventGenres)).toHaveLength(1);
  });

  it('rejects unknown artist ids without changing anything', async () => {
    useWorld({ event: eventRow(), knownArtistIds: [] });

    await expect(update({ artistIds: [A1] })).rejects.toMatchObject({ details: { missing: [A1] } });
    expect(writes('update', events)).toHaveLength(0);
  });
});

const wrapPg = (cause: object) =>
  new DrizzleQueryError('insert', [], Object.assign(new Error('pg'), cause));
const lateFk = (constraint: string) => wrapPg({ code: '23503', constraint });

/**
 * Like useWorld, but the first insert into `failOn` throws `err`, and the world then reports the venue,
 * artists and genres as gone, the way it is when the late FK violation fires.
 */
function useFailingInsert(w: World, failOn: unknown, err: unknown): void {
  const inner = world(w);
  let failed = false;
  ops = installFakeDb(db as never, [], (op) => {
    if (!failed && op.root === 'insert' && tableOf(op) === failOn) {
      failed = true;
      w.venueExists = false;
      w.knownArtistIds = [];
      w.knownGenreIds = [];
      throw err;
    }
    return inner(op);
  }).ops;
}

describe('late write errors', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const update = (input: Omit<UpdateAdminEventInput, 'expectedUpdatedAt'>) =>
    updateAdminEvent(ADMIN, EVENT_ID, {
      expectedUpdatedAt: new Date('2026-09-01T00:00:00Z'),
      ...input,
    });

  it("createAdminEvent maps a venue deleted after the check to the check's 400", async () => {
    useFailingInsert({ venueExists: true }, events, lateFk('events_venue_id_venues_id_fk'));

    const err = await createAdminEvent(ADMIN, createInput({ venueId: VENUE_ID })).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({ message: 'Venue not found', details: { field: 'venueId' } });
  });

  it("createAdminEvent maps an artist deleted after the check to the check's 400, naming it", async () => {
    useFailingInsert(
      { knownArtistIds: [A1] },
      eventArtists,
      lateFk('event_artists_artist_id_artists_id_fk'),
    );

    const err = await createAdminEvent(ADMIN, createInput({ artistIds: [A1] })).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({
      message: 'Unknown artist IDs',
      details: { field: 'artistIds', missing: [A1] },
    });
  });

  it("createAdminEvent maps a genre deleted after the check to the check's 400, naming it", async () => {
    useFailingInsert(
      { knownGenreIds: [G1] },
      eventGenres,
      lateFk('event_genres_genre_id_genres_id_fk'),
    );

    const err = await createAdminEvent(ADMIN, createInput({ genreIds: [G1] })).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({
      message: 'Unknown genre IDs',
      details: { field: 'genreIds', missing: [G1] },
    });
  });

  // The venue FK fires on the events UPDATE, which the fake can't fail on a resolver's insert hook;
  // an event_artists insert carrying the venue constraint name stands in for it.
  it("updateAdminEvent maps a venue deleted after the check to the check's 400", async () => {
    useFailingInsert(
      { event: eventRow(), venueExists: true, knownArtistIds: [A1] },
      eventArtists,
      lateFk('events_venue_id_venues_id_fk'),
    );

    const err = await update({ venueId: VENUE_ID, artistIds: [A1] }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ValidationError);
    expect(err).toMatchObject({ message: 'Venue not found', details: { field: 'venueId' } });
  });

  it("updateAdminEvent maps an artist deleted after the check to the check's 400", async () => {
    useFailingInsert(
      { event: eventRow(), knownArtistIds: [A1] },
      eventArtists,
      lateFk('event_artists_artist_id_artists_id_fk'),
    );

    const err = await update({ artistIds: [A1] }).catch((e: unknown) => e);

    expect(err).toMatchObject({
      message: 'Unknown artist IDs',
      details: { field: 'artistIds', missing: [A1] },
    });
  });

  it('maps a deadlock to a retryable 409 on create and update', async () => {
    useFailingInsert({}, events, wrapPg({ code: '40P01' }));
    await expect(createAdminEvent(ADMIN, createInput())).rejects.toBeInstanceOf(ConflictError);

    useFailingInsert(
      { event: eventRow(), knownArtistIds: [A1] },
      eventArtists,
      wrapPg({ code: '40P01' }),
    );
    await expect(update({ artistIds: [A1] })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONFLICT',
    });
  });

  it('rethrows a foreign key violation on another constraint, and unrelated errors', async () => {
    const other = lateFk('events_series_id_fk');
    useFailingInsert({}, events, other);
    await expect(createAdminEvent(ADMIN, createInput())).rejects.toBe(other);

    const boom = new Error('boom');
    useFailingInsert({ event: eventRow(), knownArtistIds: [A1] }, eventArtists, boom);
    await expect(update({ artistIds: [A1] })).rejects.toBe(boom);
  });

  it('rethrows the original error when the reference turns out to exist after all', async () => {
    const err = lateFk('events_venue_id_venues_id_fk');
    const inner = world({ venueExists: true });
    ops = installFakeDb(db as never, [], (op) => {
      if (op.root === 'insert' && tableOf(op) === events) throw err;
      return inner(op);
    }).ops;

    await expect(createAdminEvent(ADMIN, createInput({ venueId: VENUE_ID }))).rejects.toBe(err);
  });
});

describe('updateAdminEvent dedup lock order', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('takes the dedup lock before the first statement when the body names a venue, including null', async () => {
    for (const venueId of [VENUE_ID, null]) {
      vi.clearAllMocks();
      let opsAtLock: number | undefined;
      vi.mocked(acquireDedupLock).mockImplementation(async () => {
        opsAtLock = ops.length;
      });
      useWorld({ event: eventRow(), venueExists: true });

      await updateAdminEvent(ADMIN, EVENT_ID, {
        expectedUpdatedAt: new Date('2026-09-01T00:00:00Z'),
        venueId,
      });

      expect(acquireDedupLock).toHaveBeenCalledOnce();
      expect(opsAtLock).toBe(0);
    }
  });

  it('takes no dedup lock when the body does not name a venue', async () => {
    useWorld({ event: eventRow() });

    await updateAdminEvent(ADMIN, EVENT_ID, {
      expectedUpdatedAt: new Date('2026-09-01T00:00:00Z'),
      title: 'New',
    });

    expect(acquireDedupLock).not.toHaveBeenCalled();
  });
});

describe('deleteAdminEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('404s for an unknown event', async () => {
    useWorld({ event: null });

    await expect(deleteAdminEvent(ADMIN, EVENT_ID)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('cancels a published event instead of deleting it, without looking for references', async () => {
    useWorld({ event: eventRow({ status: 'PUBLISHED' }), reported: 3 });

    await deleteAdminEvent(ADMIN, EVENT_ID);

    expect(writes('delete', events)).toHaveLength(0);
    expect(setOf(writes('update', events)[0])).toMatchObject({ status: 'CANCELLED' });
    for (const table of [incomingEvents, communitySubmissions, eventReports]) {
      expect(ops.some((op) => tableOf(op) === table)).toBe(false);
    }
    expect(auditValues()).toMatchObject({
      action: 'delete_event',
      details: { previousStatus: 'PUBLISHED', mode: 'cancelled' },
    });
  });

  it.each(['CANCELLED', 'POSTPONED', 'COMPLETED'])(
    'cancels a %s event the same way',
    async (status) => {
      useWorld({ event: eventRow({ status }) });

      await deleteAdminEvent(ADMIN, EVENT_ID);

      expect(writes('delete', events)).toHaveLength(0);
      expect(setOf(writes('update', events)[0])).toMatchObject({ status: 'CANCELLED' });
    },
  );

  it('hard-deletes a draft that nothing points at', async () => {
    useWorld({ event: eventRow({ status: 'DRAFT' }) });

    await deleteAdminEvent(ADMIN, EVENT_ID);

    expect(writes('delete', events)).toHaveLength(1);
    expect(writes('update', events)).toHaveLength(0);
    expect(auditValues()).toMatchObject({ details: { previousStatus: 'DRAFT', mode: 'deleted' } });
  });

  it.each([
    [
      'an ingestion record',
      { ingested: 2 },
      { ingestionCount: 2, submissionCount: 0, reportCount: 0 },
    ],
    ['a submission', { submitted: 1 }, { ingestionCount: 0, submissionCount: 1, reportCount: 0 }],
    ['a report', { reported: 4 }, { ingestionCount: 0, submissionCount: 0, reportCount: 4 }],
    [
      'all three',
      { ingested: 1, submitted: 2, reported: 3 },
      { ingestionCount: 1, submissionCount: 2, reportCount: 3 },
    ],
  ])(
    '409s REFERENCED_DRAFT for a draft referenced by %s: nothing written, no audit, never cancelled',
    async (_label, refs, counts) => {
      useWorld({ event: eventRow({ status: 'DRAFT' }), ...refs });

      const err = await deleteAdminEvent(ADMIN, EVENT_ID).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toEqual({ reason: 'REFERENCED_DRAFT', ...counts });
      expect((err as ConflictError).message).toContain(
        `${counts.ingestionCount} ingestion records / ${counts.submissionCount} submissions / ${counts.reportCount} reports`,
      );
      expect(writes('delete', events)).toHaveLength(0);
      expect(writes('update', events)).toHaveLength(0);
      expect(writes('insert', adminAuditLog)).toHaveLength(0);
    },
  );

  it('counts references to this event only, by the right column of each table', async () => {
    useWorld({ event: eventRow({ status: 'DRAFT' }) });

    await deleteAdminEvent(ADMIN, EVENT_ID);

    const where = (table: unknown) =>
      whereOf(
        ops.find((op) => op.root === 'select' && tableOf(op) === table),
        dialect,
      );
    expect(where(incomingEvents).sql).toContain('"matched_event_id" =');
    expect(where(communitySubmissions).sql).toContain('"merged_event_id" =');
    expect(where(eventReports).sql).toContain('"event_id" =');
    for (const table of [incomingEvents, communitySubmissions, eventReports]) {
      expect(where(table).params).toEqual([EVENT_ID]);
    }
  });

  it('takes the dedup lock as its first statement, before the event row lock', async () => {
    useWorld({ event: eventRow({ status: 'DRAFT' }) });
    let statementsBeforeLock = -1;
    vi.mocked(acquireDedupLock).mockImplementation(async () => {
      statementsBeforeLock = ops.length;
    });

    await deleteAdminEvent(ADMIN, EVENT_ID);

    expect(acquireDedupLock).toHaveBeenCalledOnce();
    expect(statementsBeforeLock).toBe(0);
    expect(ops[0]?.steps.find((step) => step.name === 'for')?.args).toEqual(['update']);
  });

  it('maps a deadlock victim (40P01) to a retryable 409', async () => {
    useWorld({ event: eventRow({ status: 'DRAFT' }) });
    vi.mocked(acquireDedupLock).mockRejectedValueOnce(
      new DrizzleQueryError('select', [], Object.assign(new Error('pg'), { code: '40P01' })),
    );

    const err = await deleteAdminEvent(ADMIN, EVENT_ID).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as Error).message).toContain('retry');
  });

  it('does not turn other errors into a 409', async () => {
    useWorld({ event: eventRow({ status: 'DRAFT' }) });
    const original = new Error('boom');
    vi.mocked(acquireDedupLock).mockRejectedValueOnce(original);

    await expect(deleteAdminEvent(ADMIN, EVENT_ID)).rejects.toBe(original);
  });

  it('locks the event row FOR UPDATE before it counts anything or writes', async () => {
    useWorld({ event: eventRow({ status: 'DRAFT' }) });

    await deleteAdminEvent(ADMIN, EVENT_ID);

    const [first] = ops;
    expect(first?.root).toBe('select');
    expect(tableOf(first!)).toBe(events);
    expect(first?.steps.find((step) => step.name === 'for')?.args).toEqual(['update']);
    const lockIndex = 0;
    const firstCount = ops.findIndex((op) => tableOf(op) === eventReports);
    const deleteIndex = ops.findIndex((op) => op.root === 'delete');
    expect(lockIndex).toBeLessThan(firstCount);
    expect(firstCount).toBeLessThan(deleteIndex);
  });

  it('locks the row before cancelling a non-draft too', async () => {
    useWorld({ event: eventRow({ status: 'PUBLISHED' }) });

    await deleteAdminEvent(ADMIN, EVENT_ID);

    expect(ops[0]?.steps.find((step) => step.name === 'for')?.args).toEqual(['update']);
  });
});

describe('listAdminEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function listRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: EVENT_ID,
      title: 'Knock2 at Brooklyn Mirage',
      slug: 'knock2',
      startsAt: new Date('2026-10-17T22:00:00Z'),
      status: 'DRAFT',
      artistCount: 2,
      primarySource: 'ADMIN',
      confidence: 'ADMIN_VERIFIED',
      createdAt: new Date('2026-09-20T12:00:00Z'),
      updatedAt: new Date('2026-09-20T12:00:00Z'),
      venueId: null,
      venueName: null,
      venueCity: null,
      venueState: null,
      ...overrides,
    };
  }

  it('lists events of any status with their sources and no filter by default', async () => {
    useWorld({
      listRows: [listRow()],
      sources: [
        {
          eventId: EVENT_ID,
          sourceType: 'TICKETMASTER',
          externalId: 'tm-1',
          sourceUrl: 'https://tm.example/1',
          lastSyncedAt: new Date('2026-09-20T00:00:00Z'),
        },
      ],
    });

    const result = await listAdminEvents({});

    expect(result.data[0]).toMatchObject({
      id: EVENT_ID,
      status: 'DRAFT',
      venue: null,
      artistCount: 2,
      sources: [
        { sourceType: 'TICKETMASTER', externalId: 'tm-1', sourceUrl: 'https://tm.example/1' },
      ],
    });
    expect(result.cursor).toBeNull();
    const where = ops[0]?.steps.find((s) => s.name === 'where')?.args[0];
    expect(where).toBeUndefined();
  });

  it('includes the venue when there is one', async () => {
    useWorld({
      listRows: [
        listRow({
          venueId: VENUE_ID,
          venueName: 'Brooklyn Mirage',
          venueCity: 'Brooklyn',
          venueState: 'NY',
        }),
      ],
    });

    const result = await listAdminEvents({});

    expect(result.data[0]?.venue).toEqual({
      id: VENUE_ID,
      name: 'Brooklyn Mirage',
      city: 'Brooklyn',
      state: 'NY',
    });
  });

  it('searches titles case-insensitively and escapes LIKE wildcards in the search text', async () => {
    useWorld({ listRows: [] });

    await listAdminEvents({ q: '50%_off' });

    const where = whereOf(ops[0], dialect);
    expect(where.sql).toContain('"events"."title" ilike');
    expect(where.params).toEqual(['%50\\%\\_off%']);
  });

  it('filters by status', async () => {
    useWorld({ listRows: [] });

    await listAdminEvents({ status: 'DRAFT' });

    expect(whereOf(ops[0], dialect).params).toEqual(['DRAFT']);
  });

  it('pages newest-created first with a (createdAt, id) cursor', async () => {
    useWorld({ listRows: [listRow(), listRow({ id: '99999999-9999-4999-8999-999999999999' })] });

    const result = await listAdminEvents({ limit: 1 });

    expect(result.data).toHaveLength(1);
    expect(decodeCursor(result.cursor!)).toEqual({
      createdAt: '2026-09-20T12:00:00.000Z',
      id: EVENT_ID,
    });
  });

  it('resumes strictly before the cursor and rejects a malformed one', async () => {
    useWorld({ listRows: [] });
    await listAdminEvents({
      cursor: encodeCursor({ createdAt: '2026-09-20T12:00:00.000Z', id: EVENT_ID }),
    });
    expect(whereOf(ops[0], dialect).sql).toContain('("events"."created_at", "events"."id") < (');

    await expect(listAdminEvents({ cursor: 'bogus' })).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('getAdminEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('404s for an unknown event', async () => {
    useWorld({ event: null });

    await expect(getAdminEvent(EVENT_ID)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('returns the full curated detail, including provenance and sources', async () => {
    useWorld({
      event: eventRow({ doorTime: '21:00:00', ageRestriction: '21+', venueId: VENUE_ID }),
      detailVenue: {
        venueId: VENUE_ID,
        venueName: 'Brooklyn Mirage',
        venueSlug: 'brooklyn-mirage',
        venueCity: 'Brooklyn',
        venueState: 'NY',
      },
      sources: [
        {
          eventId: EVENT_ID,
          sourceType: 'COMMUNITY',
          externalId: 'sub-1',
          sourceUrl: null,
          lastSyncedAt: new Date('2026-09-20T00:00:00Z'),
        },
      ],
    });

    const result = await getAdminEvent(EVENT_ID);

    expect(result).toMatchObject({
      id: EVENT_ID,
      status: 'PUBLISHED',
      doorTime: '21:00:00',
      ageRestriction: '21+',
      primarySource: 'TICKETMASTER',
      confidence: 'TRUSTED_SOURCE',
      fieldProvenance: { title: 'TICKETMASTER', startsAt: 'TICKETMASTER' },
      venue: {
        id: VENUE_ID,
        name: 'Brooklyn Mirage',
        slug: 'brooklyn-mirage',
        city: 'Brooklyn',
        state: 'NY',
      },
      artists: [],
      genres: [],
      sources: [{ sourceType: 'COMMUNITY', externalId: 'sub-1' }],
    });
    expect(result).not.toHaveProperty('searchVector');
  });
});
