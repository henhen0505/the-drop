import { DrizzleQueryError } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('../../../../src/integrations/spotify', () => ({
  searchArtists: vi.fn(),
  getArtist: vi.fn(),
  isSpotifyConfigured: vi.fn(() => true),
}));
vi.mock('../../../../src/integrations/lastfm', () => ({
  getArtistInfo: vi.fn(),
  isLastfmConfigured: vi.fn(() => false),
}));
vi.mock('../../../../src/integrations/musicbrainz', () => ({ lookupBySpotifyId: vi.fn() }));
vi.mock('../../../../src/modules/artists/genre-linker', () => ({
  matchGenres: vi.fn(async () => []),
  linkArtistGenres: vi.fn(),
  replaceArtistGenres: vi.fn(),
}));

import { db } from '../../../../src/db/client';
import { getArtist as spotifyGet } from '../../../../src/integrations/spotify';
import { lookupBySpotifyId } from '../../../../src/integrations/musicbrainz';
import { artists } from '../../../../src/db/schema/artists';
import {
  ingestBySpotifyId,
  mergeSourceData,
  runArtistRefresh,
} from '../../../../src/modules/artists/ingestion.service';
import { ConflictError, NotFoundError } from '../../../../src/utils/errors';
import { mapArtistWriteError } from '../../../../src/modules/artists/artist-write-errors';
import { installFakeDb, tableOf, type RecordedOp } from '../../../helpers/fake-db';

const MBID = '55555555-5555-4555-8555-555555555555';
const SPOTIFY = {
  spotifyId: 'sp-123',
  name: 'Skrillex',
  imageUrl: null,
  spotifyUrl: 'https://open.spotify.com/artist/sp-123',
  genres: [],
  popularity: 1,
  followerCount: 1,
};
const merged = mergeSourceData(SPOTIFY, null, {
  mbid: MBID,
  name: 'Skrillex',
  disambiguation: null,
  type: null,
  country: null,
} as never);

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: 'art-1',
    name: 'Old',
    slug: 'old',
    bio: null,
    imageUrl: null,
    spotifyUrl: null,
    musicbrainzId: null,
    lastfmId: null,
    primarySource: 'SPOTIFY',
    confidence: 'TRUSTED_SOURCE',
    fieldProvenance: {},
    ...overrides,
  };
}

const forOf = (op: RecordedOp) => op.steps.find((s) => s.name === 'for')?.args[0];
const wrapped = (cause: object) =>
  new DrizzleQueryError('update', [], Object.assign(new Error('pg'), cause));
const mockDb = db as unknown as Record<string, unknown>;

beforeEach(() => vi.clearAllMocks());

describe('runArtistRefresh', () => {
  it('runs one transaction when the refresh does not change the musicbrainz id', async () => {
    const { ops } = installFakeDb(mockDb, [[row({ musicbrainzId: MBID })]]);

    await runArtistRefresh('sp-123', merged, [], ['SPOTIFY']);

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(ops.filter((op) => op.root === 'select').map(forOf)).toEqual(['no key update']);
  });

  it('reruns in a fresh FOR UPDATE transaction only after the sentinel, and writes only in the rerun', async () => {
    const { ops } = installFakeDb(mockDb, [[row()], [row()]]);

    await runArtistRefresh('sp-123', merged, [], ['SPOTIFY']);

    expect(db.transaction).toHaveBeenCalledTimes(2);
    expect(ops.map((op) => `${op.root}:${String(forOf(op) ?? '')}`)).toEqual([
      'select:no key update',
      'select:update',
      'update:',
    ]);
  });

  it('does not rerun after any other error, and maps it', async () => {
    installFakeDb(mockDb);
    vi.mocked(db.transaction).mockRejectedValueOnce(
      wrapped({ code: '23505', constraint: 'artists_musicbrainz_id_unique' }),
    );

    const err = await runArtistRefresh('sp-123', merged, [], ['SPOTIFY']).catch((e: unknown) => e);

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ field: 'musicbrainzId' });
  });

  it('maps a 23505 raised by the rerun too', async () => {
    installFakeDb(mockDb, [[row()]]);
    const normal = vi.mocked(db.transaction).getMockImplementation()!;
    vi.mocked(db.transaction)
      .mockImplementationOnce(normal)
      .mockRejectedValueOnce(
        wrapped({ code: '23505', constraint: 'artists_musicbrainz_id_unique' }),
      );

    const err = await runArtistRefresh('sp-123', merged, [], ['SPOTIFY']).catch((e: unknown) => e);

    expect(db.transaction).toHaveBeenCalledTimes(2);
    expect((err as ConflictError).details).toEqual({ field: 'musicbrainzId' });
  });

  it('gives a vanished row a 404 and does not rerun', async () => {
    installFakeDb(mockDb, [[]]);

    await expect(runArtistRefresh('sp-123', merged, [], ['SPOTIFY'])).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(db.transaction).toHaveBeenCalledTimes(1);
  });
});

describe('mapArtistWriteError', () => {
  it.each([
    ['artists_slug_unique', 'slug'],
    ['artists_spotify_id_unique', 'spotifyId'],
    ['artists_musicbrainz_id_unique', 'musicbrainzId'],
  ])('maps a 23505 on %s to a 409 naming %s', (constraint, field) => {
    const err = mapArtistWriteError(wrapped({ code: '23505', constraint }));
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ field });
  });

  it('maps a deadlock to a retryable 409', () => {
    const err = mapArtistWriteError(wrapped({ code: '40P01' }));
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).message).toMatch(/retry/);
  });

  it('returns an unknown constraint, a missing constraint and a non-database error unchanged', () => {
    const other = wrapped({ code: '23505', constraint: 'artist_genres_pkey' });
    const unnamed = wrapped({ code: '23505' });
    const plain = new Error('boom');
    expect(mapArtistWriteError(other)).toBe(other);
    expect(mapArtistWriteError(unnamed)).toBe(unnamed);
    expect(mapArtistWriteError(plain)).toBe(plain);
  });
});

describe('ingestBySpotifyId create path', () => {
  it('maps a unique violation on the insert to a field 409', async () => {
    vi.mocked(spotifyGet).mockResolvedValue(SPOTIFY as never);
    vi.mocked(lookupBySpotifyId).mockResolvedValue(null);
    installFakeDb(mockDb, [], (op) => {
      if (op.root === 'insert' && tableOf(op) === artists) {
        throw wrapped({ code: '23505', constraint: 'artists_spotify_id_unique' });
      }
      return undefined;
    });

    const err = await ingestBySpotifyId('sp-123').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ field: 'spotifyId' });
  });
});
