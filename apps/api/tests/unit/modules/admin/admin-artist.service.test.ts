import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('../../../../src/dedup/lock', () => ({ acquireDedupLock: vi.fn() }));

import { db } from '../../../../src/db/client';
import { adminAuditLog } from '../../../../src/db/schema/admin';
import { artistGenres, artists } from '../../../../src/db/schema/artists';
import { eventArtists } from '../../../../src/db/schema/events';
import { genres } from '../../../../src/db/schema/genres';
import { userArtistFollows } from '../../../../src/db/schema/user-event-states';
import { acquireDedupLock } from '../../../../src/dedup/lock';
import {
  createAdminArtist,
  deleteAdminArtist,
  getAdminArtist,
  listAdminArtists,
  updateAdminArtist,
} from '../../../../src/modules/admin/admin-artist.service';
import { ConflictError, NotFoundError, ValidationError } from '../../../../src/utils/errors';
import { decodeCursor, encodeCursor } from '../../../../src/utils/pagination';
import {
  insertsInto,
  installFakeDb,
  selectedKeys,
  stepArg,
  tableOf,
  updatesOf,
  type RecordedOp,
} from '../../../helpers/fake-db';

const ADMIN = '99999999-9999-4999-8999-999999999999';
const ARTIST_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ID = '22222222-2222-4222-8222-222222222222';
const GENRE_A = '33333333-3333-4333-8333-333333333333';
const GENRE_B = '44444444-4444-4444-8444-444444444444';
const TOKEN = '2026-11-10T12:00:00.123456Z';

function artistRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: ARTIST_ID,
    name: 'Rezz',
    slug: 'rezz',
    imageUrl: null,
    bio: 'old bio',
    spotifyId: null,
    lastfmId: null,
    musicbrainzId: null,
    spotifyUrl: null,
    soundcloudUrl: null,
    appleMusicUrl: null,
    primarySource: 'ADMIN',
    sourceUrl: null,
    lastVerifiedAt: null,
    confidence: 'ADMIN_VERIFIED',
    fieldProvenance: { name: 'ADMIN' },
    followerCount: 0,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: TOKEN,
    matchesExpected: true,
    ...overrides,
  };
}

interface World {
  /** Row returned by the locked read in update, and by getAdminArtist. */
  artist: Record<string, unknown> | null;
  /** Rows the uniqueness pre-check finds. */
  holders: Record<string, unknown>[];
  /** Rows the duplicate-name check finds. */
  duplicates: Record<string, unknown>[];
  slugTaken: boolean;
  knownGenres: string[];
  currentGenres: string[];
  eventRefs: number;
  followRefs: number;
}

function newWorld(overrides: Partial<World> = {}): World {
  return {
    artist: artistRow(),
    holders: [],
    duplicates: [],
    slugTaken: false,
    knownGenres: [GENRE_A, GENRE_B],
    currentGenres: [],
    eventRefs: 0,
    followRefs: 0,
    ...overrides,
  };
}

let ops: RecordedOp[];

/** Answers each recorded statement by what it reads, so tests don't depend on statement order. */
function useDb(world: World): void {
  const installed = installFakeDb(db as never, [], (op) => {
    const table = tableOf(op);
    const keys = selectedKeys(op);
    if (op.root === 'insert' && table === artists) return [{ id: ARTIST_ID }];
    if (op.root !== 'select') return undefined;
    if (table === artists) {
      if (keys.includes('matchesExpected') || keys.includes('bio')) {
        return world.artist ? [world.artist] : [];
      }
      if (keys.includes('primarySource')) return world.artist ? [world.artist] : [];
      if (keys.includes('musicbrainzId')) return world.holders;
      if (keys.includes('name')) return world.duplicates;
      return world.slugTaken ? [{ id: OTHER_ID }] : [];
    }
    if (table === genres) {
      const ids = world.knownGenres;
      return keys.includes('slug')
        ? ids.map((id) => ({ id, name: 'House', slug: 'house' }))
        : ids.map((id) => ({ id }));
    }
    if (table === artistGenres) {
      return keys.includes('genreId') ? world.currentGenres.map((genreId) => ({ genreId })) : [];
    }
    if (table === eventArtists) return [{ value: world.eventRefs }];
    if (table === userArtistFollows) return [{ value: world.followRefs }];
    return [];
  });
  ops = installed.ops;
}

const forOf = (op: RecordedOp) => op.steps.find((s) => s.name === 'for')?.args[0];
const lockedRead = () => ops.find((op) => op.root === 'select' && forOf(op) !== undefined);
const setKeys = (op: RecordedOp | undefined) => Object.keys((stepArg(op!, 'set') ?? {}) as object);
const setOf = (op: RecordedOp | undefined) =>
  (stepArg(op!, 'set') ?? {}) as Record<string, unknown>;
const matchesExpectedQuery = () => {
  const projection = lockedRead()!.steps[0]!.args[0] as { matchesExpected: never };
  return new PgDialect().sqlToQuery(projection.matchesExpected);
};
const auditDetails = () =>
  stepArg(insertsInto(ops, adminAuditLog)[0]!, 'values') as { action: string; details: unknown };

/** The index in `ops` at the moment the dedup lock was taken (0 means it ran before any statement). */
let opsAtLock: number | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  opsAtLock = undefined;
  vi.mocked(acquireDedupLock).mockImplementation(async () => {
    opsAtLock = ops.length;
  });
});

describe('createAdminArtist', () => {
  it('takes the dedup lock as the first statement of the transaction', async () => {
    useDb(newWorld());
    await createAdminArtist(ADMIN, { name: 'Rezz' });

    expect(acquireDedupLock).toHaveBeenCalledOnce();
    expect(opsAtLock).toBe(0);
  });

  it('stamps ADMIN only on the fields present in the body, with ADMIN source and confidence', async () => {
    useDb(newWorld());
    await createAdminArtist(ADMIN, {
      name: 'Rezz',
      bio: 'hello',
      spotifyId: 'a'.repeat(22),
      genreIds: [GENRE_A],
    });

    const values = stepArg(insertsInto(ops, artists)[0]!, 'values') as Record<string, unknown>;
    expect(values).toMatchObject({
      name: 'Rezz',
      slug: 'rezz',
      bio: 'hello',
      spotifyId: 'a'.repeat(22),
      imageUrl: null,
      primarySource: 'ADMIN',
      confidence: 'ADMIN_VERIFIED',
      lastVerifiedAt: null,
      fieldProvenance: { name: 'ADMIN', bio: 'ADMIN', genres: 'ADMIN' },
    });
    expect(insertsInto(ops, artistGenres)).toHaveLength(1);
  });

  it('writes no genre rows and no genres stamp for an empty genre list', async () => {
    useDb(newWorld());
    await createAdminArtist(ADMIN, { name: 'Rezz', genreIds: [] });

    const values = stepArg(insertsInto(ops, artists)[0]!, 'values') as Record<string, unknown>;
    expect(values.fieldProvenance).toEqual({ name: 'ADMIN' });
    expect(insertsInto(ops, artistGenres)).toHaveLength(0);
  });

  it('derives the slug from the name, adds a suffix on collision, and has a fallback for a non-Latin name', async () => {
    useDb(newWorld());
    await createAdminArtist(ADMIN, { name: 'Boris Brejcha' });
    expect(stepArg(insertsInto(ops, artists)[0]!, 'values')).toMatchObject({
      slug: 'boris-brejcha',
    });

    useDb(newWorld({ slugTaken: true }));
    await createAdminArtist(ADMIN, { name: 'Boris Brejcha' });
    expect((stepArg(insertsInto(ops, artists)[0]!, 'values') as { slug: string }).slug).toMatch(
      /^boris-brejcha-[a-z0-9]{6}$/,
    );

    useDb(newWorld());
    await createAdminArtist(ADMIN, { name: '東京' });
    expect((stepArg(insertsInto(ops, artists)[0]!, 'values') as { slug: string }).slug).toMatch(
      /^artist-[a-z0-9]{6}$/,
    );
  });

  it.each([
    ['slug', { slug: 'rezz' }],
    ['spotifyId', { spotifyId: 'a'.repeat(22) }],
    ['musicbrainzId', { musicbrainzId: '55555555-5555-4555-8555-555555555555' }],
  ] as const)('409s with details.field %s when another artist holds it', async (field, body) => {
    useDb(
      newWorld({
        holders: [
          {
            id: OTHER_ID,
            slug: body.slug ?? 'other',
            spotifyId: 'spotifyId' in body ? body.spotifyId : null,
            musicbrainzId: 'musicbrainzId' in body ? body.musicbrainzId : null,
          },
        ],
      }),
    );

    const err = await createAdminArtist(ADMIN, { name: 'Rezz', ...body }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ field, artistId: OTHER_ID });
    expect(insertsInto(ops, artists)).toHaveLength(0);
  });

  it('409s DUPLICATE_NAME with the matching artists, and confirmDuplicateName skips the check', async () => {
    const match = { id: OTHER_ID, name: 'REZZ', slug: 'rezz-2', spotifyId: null };
    useDb(newWorld({ duplicates: [match] }));

    const err = await createAdminArtist(ADMIN, { name: 'Rezz' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ reason: 'DUPLICATE_NAME', matches: [match] });
    expect(insertsInto(ops, artists)).toHaveLength(0);

    useDb(newWorld({ duplicates: [match] }));
    await createAdminArtist(ADMIN, { name: 'Rezz', confirmDuplicateName: true });
    expect(insertsInto(ops, artists)).toHaveLength(1);
  });

  it('400s on unknown genre ids, naming them, before inserting', async () => {
    useDb(newWorld({ knownGenres: [GENRE_A] }));

    const err = await createAdminArtist(ADMIN, {
      name: 'Rezz',
      genreIds: [GENRE_A, GENRE_B],
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).details).toEqual({ field: 'genreIds', missing: [GENRE_B] });
    expect(insertsInto(ops, artists)).toHaveLength(0);
  });

  it('puts the bio and every URL in the create audit snapshot', async () => {
    useDb(newWorld());
    await createAdminArtist(ADMIN, {
      name: 'Rezz',
      bio: 'hello',
      imageUrl: 'https://i.example/x.jpg',
      spotifyUrl: 'https://s.example',
      soundcloudUrl: 'https://sc.example',
      appleMusicUrl: 'https://am.example',
    });

    expect(auditDetails().details).toMatchObject({
      bio: 'hello',
      imageUrl: 'https://i.example/x.jpg',
      spotifyUrl: 'https://s.example',
      soundcloudUrl: 'https://sc.example',
      appleMusicUrl: 'https://am.example',
    });
  });

  it('records an audit snapshot of the new artist', async () => {
    useDb(newWorld());
    await createAdminArtist(ADMIN, { name: 'Rezz', genreIds: [GENRE_A] });

    expect(auditDetails()).toMatchObject({
      action: 'create_artist',
      details: { name: 'Rezz', slug: 'rezz', spotifyId: null, genreIds: [GENRE_A] },
    });
  });

  describe('database errors, mapped outside the transaction', () => {
    const wrap = (cause: object) =>
      new DrizzleQueryError('insert', [], Object.assign(new Error('pg'), cause));

    it.each([
      ['artists_slug_unique', 'slug'],
      ['artists_spotify_id_unique', 'spotifyId'],
      ['artists_musicbrainz_id_unique', 'musicbrainzId'],
    ])('maps a 23505 on %s to a 409 naming %s', async (constraint, field) => {
      useDb(newWorld());
      vi.mocked(db.transaction).mockRejectedValueOnce(wrap({ code: '23505', constraint }));

      const err = await createAdminArtist(ADMIN, { name: 'Rezz' }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toEqual({ field });
    });

    it('rethrows a 23505 from some other constraint, and one with no constraint name', async () => {
      useDb(newWorld());
      const other = wrap({ code: '23505', constraint: 'artist_genres_pkey' });
      vi.mocked(db.transaction).mockRejectedValueOnce(other);
      await expect(createAdminArtist(ADMIN, { name: 'Rezz' })).rejects.toBe(other);

      const unnamed = wrap({ code: '23505' });
      vi.mocked(db.transaction).mockRejectedValueOnce(unnamed);
      await expect(createAdminArtist(ADMIN, { name: 'Rezz' })).rejects.toBe(unnamed);
    });

    it('maps a deadlock (40P01) to a retryable 409', async () => {
      useDb(newWorld());
      vi.mocked(db.transaction).mockRejectedValueOnce(wrap({ code: '40P01' }));

      const err = await createAdminArtist(ADMIN, { name: 'Rezz' }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).message).toMatch(/retry/);
    });
  });
});

describe('updateAdminArtist', () => {
  const patch = (body: Record<string, unknown>) =>
    updateAdminArtist(ADMIN, ARTIST_ID, { expectedUpdatedAt: TOKEN, ...body } as never);

  describe('locking', () => {
    it.each([
      ['only bio', 'no key update', { bio: 'new' }],
      ['only genres', 'no key update', { genreIds: [GENRE_A] }],
      ['only an unlock', 'no key update', { unlockFields: ['name'] }],
      ['a rename', 'no key update', { name: 'Rezz Two' }],
      ['a new slug', 'update', { slug: 'rezz-two' }],
      ['the stored slug', 'update', { slug: 'rezz' }],
      ['a spotifyId', 'update', { spotifyId: 'b'.repeat(22) }],
      ['a musicbrainzId', 'update', { musicbrainzId: '55555555-5555-4555-8555-555555555555' }],
      ['musicbrainzId null', 'update', { musicbrainzId: null }],
    ])('a body with %s reads the row with lock mode "%s"', async (_label, mode, body) => {
      useDb(newWorld());
      await patch(body);
      expect(forOf(lockedRead()!)).toBe(mode);
    });

    it('takes no dedup lock for a body without name or slug', async () => {
      useDb(newWorld());
      await patch({ bio: 'new', genreIds: [GENRE_A], unlockFields: ['name'] });
      expect(acquireDedupLock).not.toHaveBeenCalled();
    });

    it.each([{ name: 'Rezz Two' }, { slug: 'rezz-two' }, { slug: 'rezz' }])(
      'takes the dedup lock first when the body has %o',
      async (body) => {
        useDb(newWorld());
        await patch(body);
        expect(acquireDedupLock).toHaveBeenCalledOnce();
        expect(opsAtLock).toBe(0);
      },
    );
  });

  describe('stale check', () => {
    it('409s STALE with the current updatedAt, and writes nothing', async () => {
      useDb(
        newWorld({
          artist: artistRow({ matchesExpected: false, updatedAt: '2026-11-10T12:00:01.000001Z' }),
        }),
      );

      const err = await patch({ bio: 'new' }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toEqual({
        reason: 'STALE',
        updatedAt: '2026-11-10T12:00:01.000001Z',
      });
      expect(updatesOf(ops, artists)).toHaveLength(0);
      expect(insertsInto(ops, adminAuditLog)).toHaveLength(0);
    });

    it('compares in SQL with the token as a parameter, at full precision for a six-digit token', async () => {
      useDb(newWorld());
      await patch({ bio: 'new' });

      const query = matchesExpectedQuery();
      expect(query.params).toContain(TOKEN);
      expect(query.sql).not.toContain('date_trunc');
      expect(query.sql).toContain('"updated_at" = $');
    });

    it('compares at millisecond precision for a token with three or fewer fractional digits', async () => {
      useDb(newWorld());
      await updateAdminArtist(ADMIN, ARTIST_ID, {
        expectedUpdatedAt: '2026-11-10T12:00:00.123Z',
        bio: 'new',
      } as never);

      expect(matchesExpectedQuery().sql).toContain('date_trunc');
    });

    it('404s when the artist does not exist', async () => {
      useDb(newWorld({ artist: null }));
      await expect(patch({ bio: 'new' })).rejects.toBeInstanceOf(NotFoundError);
    });
  });

  describe('what is written', () => {
    it('puts only changed columns in SET, and stamps only those fields', async () => {
      useDb(newWorld({ artist: artistRow({ slug: 'rezz', spotifyId: 'a'.repeat(22) }) }));

      await patch({ slug: 'rezz', spotifyId: 'a'.repeat(22), name: 'Rezz', bio: 'new bio' });

      const update = updatesOf(ops, artists)[0];
      expect(setKeys(update).sort()).toEqual(['bio', 'fieldProvenance', 'updatedAt']);
      expect(setOf(update).fieldProvenance).toEqual({ name: 'ADMIN', bio: 'ADMIN' });
    });

    it('never names slug, spotifyId or musicbrainzId in SET when they are unchanged', async () => {
      useDb(
        newWorld({
          artist: artistRow({
            slug: 'rezz',
            spotifyId: 'a'.repeat(22),
            musicbrainzId: '55555555-5555-4555-8555-555555555555',
          }),
        }),
      );

      await patch({
        slug: 'rezz',
        spotifyId: 'a'.repeat(22),
        musicbrainzId: '55555555-5555-4555-8555-555555555555',
        bio: 'new bio',
      });

      const keys = setKeys(updatesOf(ops, artists)[0]);
      expect(keys).not.toContain('slug');
      expect(keys).not.toContain('spotifyId');
      expect(keys).not.toContain('musicbrainzId');
    });

    it('does not stamp the non-lockable slug or spotifyId when they change', async () => {
      useDb(newWorld());
      await patch({ slug: 'rezz-two', spotifyId: 'b'.repeat(22) });

      const update = updatesOf(ops, artists)[0];
      expect(setKeys(update)).toEqual(expect.arrayContaining(['slug', 'spotifyId']));
      expect(setKeys(update)).not.toContain('fieldProvenance');
    });

    it('writes nothing and records no audit row when the body changes nothing', async () => {
      useDb(newWorld());

      await patch({ name: 'Rezz', bio: 'old bio', unlockFields: ['imageUrl'] });

      expect(updatesOf(ops, artists)).toHaveLength(0);
      expect(insertsInto(ops, adminAuditLog)).toHaveLength(0);
    });

    it('sets null and stamps ADMIN when a field is cleared', async () => {
      useDb(newWorld());
      await patch({ bio: null });

      const update = updatesOf(ops, artists)[0];
      expect(setOf(update).bio).toBeNull();
      expect(setOf(update).fieldProvenance).toEqual({ name: 'ADMIN', bio: 'ADMIN' });
    });

    it('replaces genres and stamps them only when the set changes (order is ignored)', async () => {
      useDb(newWorld({ currentGenres: [GENRE_A, GENRE_B] }));
      await patch({ genreIds: [GENRE_B, GENRE_A] });
      expect(updatesOf(ops, artists)).toHaveLength(0);

      useDb(newWorld({ currentGenres: [GENRE_A] }));
      await patch({ genreIds: [GENRE_B] });
      expect(setOf(updatesOf(ops, artists)[0]).fieldProvenance).toEqual({
        name: 'ADMIN',
        genres: 'ADMIN',
      });
      expect(ops.filter((op) => op.root === 'delete' && tableOf(op) === artistGenres)).toHaveLength(
        1,
      );
      expect(insertsInto(ops, artistGenres)).toHaveLength(1);
      expect(auditDetails().details).toMatchObject({
        changes: { genres: { from: [GENRE_A], to: [GENRE_B] } },
      });
    });

    it('clearing all genres deletes the links and inserts none', async () => {
      useDb(newWorld({ currentGenres: [GENRE_A] }));
      await patch({ genreIds: [] });

      expect(ops.filter((op) => op.root === 'delete' && tableOf(op) === artistGenres)).toHaveLength(
        1,
      );
      expect(insertsInto(ops, artistGenres)).toHaveLength(0);
    });
  });

  describe('unlock', () => {
    it('removes an ADMIN key, leaves other keys, and reports what was unlocked', async () => {
      useDb(
        newWorld({
          artist: artistRow({
            fieldProvenance: { name: 'ADMIN', bio: 'ADMIN', imageUrl: 'SPOTIFY' },
          }),
        }),
      );

      await patch({ unlockFields: ['bio', 'imageUrl'] });

      const update = updatesOf(ops, artists)[0];
      expect(setKeys(update).sort()).toEqual(['fieldProvenance', 'updatedAt']);
      expect(setOf(update).fieldProvenance).toEqual({ name: 'ADMIN', imageUrl: 'SPOTIFY' });
      expect(auditDetails()).toMatchObject({
        action: 'update_artist',
        details: { unlocked: ['bio'] },
      });
    });
  });

  describe('conflicts', () => {
    it('409s when a changed spotifyId is held by another artist', async () => {
      useDb(
        newWorld({
          holders: [{ id: OTHER_ID, slug: 'x', spotifyId: 'b'.repeat(22), musicbrainzId: null }],
        }),
      );

      const err = await patch({ spotifyId: 'b'.repeat(22) }).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toEqual({ field: 'spotifyId', artistId: OTHER_ID });
      expect(updatesOf(ops, artists)).toHaveLength(0);
    });

    it('does not look for holders of a value that did not change', async () => {
      useDb(newWorld({ artist: artistRow({ spotifyId: 'a'.repeat(22) }) }));
      await patch({ spotifyId: 'a'.repeat(22), bio: 'new' });

      // locked read, genre-free: no uniqueness select (it would select musicbrainzId without name)
      const holderReads = ops.filter(
        (op) =>
          op.root === 'select' &&
          tableOf(op) === artists &&
          selectedKeys(op).includes('musicbrainzId') &&
          !selectedKeys(op).includes('bio'),
      );
      expect(holderReads).toHaveLength(0);
    });

    it('409s DUPLICATE_NAME on a rename, and confirmDuplicateName skips it', async () => {
      const match = { id: OTHER_ID, name: 'Other Rezz', slug: 'rezz-x', spotifyId: null };
      useDb(newWorld({ duplicates: [match] }));

      const err = await patch({ name: 'Other Rezz' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toEqual({
        reason: 'DUPLICATE_NAME',
        matches: [match],
      });

      useDb(newWorld({ duplicates: [match] }));
      await patch({ name: 'Other Rezz', confirmDuplicateName: true });
      expect(updatesOf(ops, artists)).toHaveLength(1);
    });

    it('runs the duplicate check for a slug edit, and not for an unchanged name and slug', async () => {
      const match = { id: OTHER_ID, name: 'X Y', slug: 'x--y', spotifyId: null };
      useDb(newWorld({ duplicates: [match] }));
      await expect(patch({ slug: 'x-y' })).rejects.toBeInstanceOf(ConflictError);

      useDb(newWorld({ duplicates: [match] }));
      await patch({ name: 'Rezz', slug: 'rezz', bio: 'new' });
      expect(updatesOf(ops, artists)).toHaveLength(1);
    });

    it.each(['22007', '22008', '22009'])(
      'maps SQLSTATE %s from the token cast to a 400',
      async (code) => {
        useDb(newWorld());
        vi.mocked(db.transaction).mockRejectedValueOnce(
          new DrizzleQueryError('select', [], Object.assign(new Error('pg'), { code })),
        );

        const err = await patch({ bio: 'x' }).catch((e: unknown) => e);

        expect(err).toBeInstanceOf(ValidationError);
        expect((err as ValidationError).details).toEqual({ field: 'expectedUpdatedAt' });
      },
    );

    it('maps a 23505 per constraint and a 40P01 to a retryable 409', async () => {
      useDb(newWorld());
      const wrap = (cause: object) =>
        new DrizzleQueryError('update', [], Object.assign(new Error('pg'), cause));

      vi.mocked(db.transaction).mockRejectedValueOnce(
        wrap({ code: '23505', constraint: 'artists_musicbrainz_id_unique' }),
      );
      const unique = await patch({ bio: 'x' }).catch((e: unknown) => e);
      expect((unique as ConflictError).details).toEqual({ field: 'musicbrainzId' });

      vi.mocked(db.transaction).mockRejectedValueOnce(wrap({ code: '40P01' }));
      const deadlock = await patch({ bio: 'x' }).catch((e: unknown) => e);
      expect(deadlock).toBeInstanceOf(ConflictError);
      expect((deadlock as ConflictError).message).toMatch(/retry/);
    });
  });

  it('audits only what changed, with from and to values', async () => {
    useDb(newWorld());
    await patch({ bio: 'new bio', name: 'Rezz' });

    expect(auditDetails()).toMatchObject({
      action: 'update_artist',
      details: { changes: { bio: { from: 'old bio', to: 'new bio' } } },
    });
    expect(Object.keys((auditDetails().details as { changes: object }).changes)).toEqual(['bio']);
  });
});

describe('deleteAdminArtist', () => {
  it('takes the dedup lock first, then locks the row FOR UPDATE before counting references', async () => {
    useDb(newWorld());
    await deleteAdminArtist(ADMIN, ARTIST_ID);

    expect(opsAtLock).toBe(0);
    const lockIndex = ops.findIndex((op) => op.root === 'select' && forOf(op) === 'update');
    const countIndexes = ops.flatMap((op, i) =>
      op.root === 'select' && [eventArtists, userArtistFollows].includes(tableOf(op) as never)
        ? [i]
        : [],
    );
    expect(lockIndex).toBeGreaterThanOrEqual(0);
    expect(countIndexes).toHaveLength(2);
    expect(Math.max(lockIndex)).toBeLessThan(Math.min(...countIndexes));
  });

  it('409s with both counts and deletes nothing when the artist is referenced', async () => {
    useDb(newWorld({ eventRefs: 2, followRefs: 5 }));

    const err = await deleteAdminArtist(ADMIN, ARTIST_ID).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ eventCount: 2, followerCount: 5 });
    expect(ops.filter((op) => op.root === 'delete')).toHaveLength(0);
    expect(insertsInto(ops, adminAuditLog)).toHaveLength(0);
  });

  it('409s when only followers reference it', async () => {
    useDb(newWorld({ followRefs: 1 }));
    const err = await deleteAdminArtist(ADMIN, ARTIST_ID).catch((e: unknown) => e);
    expect((err as ConflictError).details).toEqual({ eventCount: 0, followerCount: 1 });
  });

  it('deletes and records a snapshot of the artist', async () => {
    useDb(newWorld({ artist: artistRow({ spotifyId: 'a'.repeat(22) }) }));

    await deleteAdminArtist(ADMIN, ARTIST_ID);

    expect(ops.filter((op) => op.root === 'delete' && tableOf(op) === artists)).toHaveLength(1);
    expect(auditDetails()).toMatchObject({
      action: 'delete_artist',
      details: {
        name: 'Rezz',
        slug: 'rezz',
        spotifyId: 'a'.repeat(22),
        musicbrainzId: null,
        primarySource: 'ADMIN',
      },
    });
  });

  it('404s for an unknown artist, and maps a deadlock to a retryable 409', async () => {
    useDb(newWorld({ artist: null }));
    await expect(deleteAdminArtist(ADMIN, ARTIST_ID)).rejects.toBeInstanceOf(NotFoundError);

    vi.mocked(db.transaction).mockRejectedValueOnce(
      new DrizzleQueryError('delete', [], Object.assign(new Error('pg'), { code: '40P01' })),
    );
    const err = await deleteAdminArtist(ADMIN, ARTIST_ID).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).message).toMatch(/retry/);
  });
});

describe('reads', () => {
  it('getAdminArtist returns lockedFields from ADMIN keys only, with the microsecond updatedAt', async () => {
    useDb(
      newWorld({
        artist: artistRow({
          primarySource: 'ADMIN',
          fieldProvenance: { name: 'ADMIN', bio: 'LASTFM', spotifyId: 'ADMIN' },
        }),
      }),
    );

    const detail = await getAdminArtist(ARTIST_ID);

    expect(detail.lockedFields).toEqual(['name']);
    expect(detail.updatedAt).toBe(TOKEN);
    expect(detail).not.toHaveProperty('matchesExpected');
    expect(detail).not.toHaveProperty('searchVector');
  });

  it('getAdminArtist 404s for an unknown id', async () => {
    useDb(newWorld({ artist: null }));
    await expect(getAdminArtist(ARTIST_ID)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('listAdminArtists maps lockedFields and pages with a name/id cursor', async () => {
    const rows = [1, 2, 3].map((n) => ({
      id: `00000000-0000-4000-8000-00000000000${n}`,
      name: `Artist ${n}`,
      slug: `artist-${n}`,
      imageUrl: null,
      spotifyId: null,
      primarySource: 'ADMIN',
      confidence: 'ADMIN_VERIFIED',
      followerCount: 0,
      eventCount: 0,
      fieldProvenance: n === 1 ? { name: 'ADMIN' } : {},
      createdAt: new Date('2026-11-01T00:00:00Z'),
      updatedAt: TOKEN,
    }));
    installFakeDb(db as never, [rows]);

    const result = await listAdminArtists({ limit: 2 });

    expect(result.data).toHaveLength(2);
    expect(result.data[0]?.lockedFields).toEqual(['name']);
    expect(result.data[1]?.lockedFields).toEqual([]);
    expect(decodeCursor(result.cursor!)).toEqual({ name: 'Artist 2', id: rows[1]!.id });
  });

  it('listAdminArtists rejects a cursor whose id is not a uuid', async () => {
    installFakeDb(db as never, [[]]);
    const cursor = encodeCursor({ name: 'x', id: "1'; drop table artists" });
    await expect(listAdminArtists({ cursor })).rejects.toBeInstanceOf(ValidationError);
  });
});
