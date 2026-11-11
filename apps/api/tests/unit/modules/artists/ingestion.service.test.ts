import { describe, expect, it, vi } from 'vitest';
import { logger } from '../../../../src/utils/logger';
import {
  mergeSourceData,
  refreshExistingArtist,
  RefreshNeedsExclusiveLock,
} from '../../../../src/modules/artists/ingestion.service';
import { NotFoundError } from '../../../../src/utils/errors';
import { artists } from '../../../../src/db/schema/artists';
import { createFakeTx, stepArg, updatesOf } from '../../../helpers/fake-db';
import type { SpotifyArtistResult } from '../../../../src/integrations/spotify';
import type { LastfmArtistResult } from '../../../../src/integrations/lastfm';
import type { MusicBrainzArtistResult } from '../../../../src/integrations/musicbrainz';

const SPOTIFY: SpotifyArtistResult = {
  spotifyId: 'sp-123',
  name: 'Skrillex',
  imageUrl: 'https://img.spotify.com/skrillex.jpg',
  spotifyUrl: 'https://open.spotify.com/artist/sp-123',
  genres: ['dubstep', 'edm'],
  popularity: 85,
  followerCount: 15_000_000,
};

const LASTFM: LastfmArtistResult = {
  name: 'Skrillex',
  mbid: 'mb-456',
  bio: 'Skrillex is an American DJ and record producer.',
  tags: ['electronic', 'dubstep', 'bass music'],
  similarArtists: ['Diplo', 'Marshmello'],
  listeners: 5_000_000,
  playcount: 200_000_000,
};

const MUSICBRAINZ: MusicBrainzArtistResult = {
  mbid: 'mb-456',
  name: 'Skrillex',
  disambiguation: 'American electronic musician',
  type: 'Person',
  country: 'US',
};

describe('mergeSourceData', () => {
  it('uses Spotify as highest priority for shared fields', () => {
    const result = mergeSourceData(SPOTIFY, LASTFM, MUSICBRAINZ);

    expect(result.name).toBe('Skrillex');
    expect(result.fieldProvenance.name).toBe('SPOTIFY');
    expect(result.primarySource).toBe('SPOTIFY');
    expect(result.confidence).toBe('TRUSTED_SOURCE');
  });

  it('takes imageUrl from Spotify', () => {
    const result = mergeSourceData(SPOTIFY, LASTFM, MUSICBRAINZ);

    expect(result.imageUrl).toBe('https://img.spotify.com/skrillex.jpg');
    expect(result.fieldProvenance.imageUrl).toBe('SPOTIFY');
  });

  it('takes bio from Last.fm', () => {
    const result = mergeSourceData(SPOTIFY, LASTFM, MUSICBRAINZ);

    expect(result.bio).toBe('Skrillex is an American DJ and record producer.');
    expect(result.fieldProvenance.bio).toBe('LASTFM');
  });

  it('takes musicbrainzId from MusicBrainz over Last.fm mbid', () => {
    const result = mergeSourceData(SPOTIFY, LASTFM, MUSICBRAINZ);

    expect(result.musicbrainzId).toBe('mb-456');
    expect(result.fieldProvenance.musicbrainzId).toBe('MUSICBRAINZ');
  });

  it('falls back to Last.fm mbid when no MusicBrainz data', () => {
    const result = mergeSourceData(SPOTIFY, LASTFM, null);

    expect(result.musicbrainzId).toBe('mb-456');
    expect(result.fieldProvenance.musicbrainzId).toBe('LASTFM');
  });

  it('collects externalTags from both Spotify and Last.fm', () => {
    const result = mergeSourceData(SPOTIFY, LASTFM, null);

    expect(result.externalTags).toContain('dubstep');
    expect(result.externalTags).toContain('edm');
    expect(result.externalTags).toContain('electronic');
    expect(result.externalTags).toContain('bass music');
  });

  it('handles Spotify-only data', () => {
    const result = mergeSourceData(SPOTIFY, null, null);

    expect(result.name).toBe('Skrillex');
    expect(result.bio).toBeNull();
    expect(result.primarySource).toBe('SPOTIFY');
    expect(result.confidence).toBe('TRUSTED_SOURCE');
    expect(result.spotifyId).toBe('sp-123');
    expect(result.lastfmId).toBeNull();
    expect(result.musicbrainzId).toBeNull();
  });

  it('handles Last.fm-only data', () => {
    const result = mergeSourceData(null, LASTFM, null);

    expect(result.name).toBe('Skrillex');
    expect(result.imageUrl).toBeNull();
    expect(result.primarySource).toBe('LASTFM');
    expect(result.confidence).toBe('UNVERIFIED');
    expect(result.bio).toBe('Skrillex is an American DJ and record producer.');
    expect(result.lastfmId).toBe('Skrillex');
  });

  it('handles MusicBrainz-only data', () => {
    const result = mergeSourceData(null, null, MUSICBRAINZ);

    expect(result.name).toBe('Skrillex');
    expect(result.primarySource).toBe('MUSICBRAINZ');
    expect(result.confidence).toBe('UNVERIFIED');
    expect(result.musicbrainzId).toBe('mb-456');
  });

  it('produces empty result when no sources', () => {
    const result = mergeSourceData(null, null, null);

    expect(result.name).toBe('');
    expect(result.primarySource).toBe('ADMIN');
    expect(result.confidence).toBe('UNVERIFIED');
    expect(result.externalTags).toEqual([]);
  });

  it('sets spotifyUrl from Spotify', () => {
    const result = mergeSourceData(SPOTIFY, null, null);

    expect(result.spotifyUrl).toBe('https://open.spotify.com/artist/sp-123');
    expect(result.fieldProvenance.spotifyUrl).toBe('SPOTIFY');
  });

  it('records lastfmId as the artist name', () => {
    const result = mergeSourceData(null, LASTFM, null);

    expect(result.lastfmId).toBe('Skrillex');
    expect(result.fieldProvenance.lastfmId).toBe('LASTFM');
  });
});

describe('refreshExistingArtist', () => {
  function row(overrides: Record<string, unknown> = {}) {
    return {
      id: 'art-1',
      name: 'Old',
      slug: 'old',
      bio: 'old bio',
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

  it('locks the row FOR UPDATE when asked, then updates and replaces genres, with no advisory lock', async () => {
    const merged = mergeSourceData(SPOTIFY, LASTFM, MUSICBRAINZ);
    const { tx, ops } = createFakeTx([[row()]]);

    const result = await refreshExistingArtist(tx, 'sp-123', merged, ['g1'], ['SPOTIFY'], 'update');

    expect(ops.map((o) => o.root)).toEqual(['select', 'update', 'delete', 'insert']);
    expect(ops[0]?.steps.find((s) => s.name === 'for')?.args[0]).toBe('update');
    expect(ops.some((o) => o.root === 'execute')).toBe(false);
    expect(result).toMatchObject({ artistId: 'art-1', slug: 'old', isNew: false, genresLinked: 1 });
    expect(result.skippedLocked).toEqual([]);
  });

  it('golden: writes exactly the columns the old update wrote when nothing is ADMIN', async () => {
    const merged = mergeSourceData(SPOTIFY, LASTFM, MUSICBRAINZ);
    const { tx, ops } = createFakeTx([[row()]]);

    await refreshExistingArtist(tx, 'sp-123', merged, [], ['SPOTIFY'], 'update');

    const set = stepArg(updatesOf(ops, artists)[0]!, 'set') as Record<string, unknown>;
    expect(Object.keys(set).sort()).toEqual(
      [
        'name',
        'imageUrl',
        'bio',
        'lastfmId',
        'musicbrainzId',
        'spotifyUrl',
        'primarySource',
        'confidence',
        'fieldProvenance',
        'lastVerifiedAt',
        'updatedAt',
      ].sort(),
    );
    expect(set.fieldProvenance).toEqual(merged.fieldProvenance);
    expect(set.name).toBe('Skrillex');
  });

  it('keeps ADMIN fields and genres out of the write when locked', async () => {
    const merged = mergeSourceData(SPOTIFY, LASTFM, MUSICBRAINZ);
    const locked = row({ fieldProvenance: { name: 'ADMIN', bio: 'ADMIN', genres: 'ADMIN' } });
    const { tx, ops } = createFakeTx([[locked]]);

    const result = await refreshExistingArtist(tx, 'sp-123', merged, ['g1'], ['SPOTIFY'], 'update');

    const set = stepArg(updatesOf(ops, artists)[0]!, 'set') as Record<string, unknown>;
    expect(set).not.toHaveProperty('name');
    expect(set).not.toHaveProperty('bio');
    expect(set.fieldProvenance).toMatchObject({ name: 'ADMIN', bio: 'ADMIN', genres: 'ADMIN' });
    expect(ops.some((o) => o.root === 'delete' || o.root === 'insert')).toBe(false);
    expect(result.name).toBe('Old');
    expect(result.genresLinked).toBe(0);
    expect(result.skippedLocked?.sort()).toEqual(['bio', 'name']);
  });

  it('preserves a stored bio and MBID when the fail-soft sources returned nothing', async () => {
    const merged = mergeSourceData(SPOTIFY, null, null);
    const stored = row({
      bio: 'kept',
      musicbrainzId: '11111111-1111-1111-1111-111111111111',
      fieldProvenance: { bio: 'LASTFM', musicbrainzId: 'MUSICBRAINZ' },
    });
    const { tx, ops } = createFakeTx([[stored]]);

    const result = await refreshExistingArtist(tx, 'sp-123', merged, [], ['SPOTIFY']);

    const set = stepArg(updatesOf(ops, artists)[0]!, 'set') as Record<string, unknown>;
    expect(set).not.toHaveProperty('bio');
    expect(set).not.toHaveProperty('musicbrainzId');
    expect(set.fieldProvenance).toMatchObject({ bio: 'LASTFM', musicbrainzId: 'MUSICBRAINZ' });
    expect(result.nullsPreserved?.sort()).toEqual(['bio', 'musicbrainzId']);
  });

  it('throws NotFoundError when the row is gone by the time the lock is taken', async () => {
    const merged = mergeSourceData(SPOTIFY, null, null);
    const { tx, ops } = createFakeTx([[]]);

    await expect(
      refreshExistingArtist(tx, 'sp-123', merged, [], ['SPOTIFY']),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(ops).toHaveLength(1);
  });

  it('default mode with a changed musicbrainz id throws the sentinel after the select alone', async () => {
    const merged = mergeSourceData(SPOTIFY, LASTFM, MUSICBRAINZ);
    const { tx, ops } = createFakeTx([[row()]]);

    await expect(
      refreshExistingArtist(tx, 'sp-123', merged, ['g1'], ['SPOTIFY']),
    ).rejects.toBeInstanceOf(RefreshNeedsExclusiveLock);

    expect(ops.map((o) => o.root)).toEqual(['select']);
    expect(ops[0]?.steps.find((s) => s.name === 'for')?.args[0]).toBe('no key update');
  });

  it('default mode with an unchanged musicbrainz id writes under NO KEY UPDATE without naming it in SET', async () => {
    const merged = mergeSourceData(SPOTIFY, LASTFM, MUSICBRAINZ);
    const { tx, ops } = createFakeTx([[row({ musicbrainzId: merged.musicbrainzId })]]);

    await refreshExistingArtist(tx, 'sp-123', merged, [], ['SPOTIFY']);

    expect(ops[0]?.steps.find((s) => s.name === 'for')?.args[0]).toBe('no key update');
    const set = stepArg(updatesOf(ops, artists)[0]!, 'set') as Record<string, unknown>;
    expect(set).not.toHaveProperty('musicbrainzId');
    expect(set).not.toHaveProperty('slug');
    expect(set).not.toHaveProperty('spotifyId');
  });

  it('never writes spotify_id, and warns with both values when the API echoed another id', async () => {
    const merged = { ...mergeSourceData(SPOTIFY, null, null), spotifyId: 'sp-other' };
    const warn = vi.spyOn(logger, 'warn').mockImplementation((() => undefined) as never);
    const { tx, ops } = createFakeTx([[row()]]);

    await refreshExistingArtist(tx, 'sp-123', merged, [], ['SPOTIFY']);

    const set = stepArg(updatesOf(ops, artists)[0]!, 'set') as Record<string, unknown>;
    expect(set).not.toHaveProperty('spotifyId');
    expect(warn).toHaveBeenCalledWith(
      { lookupSpotifyId: 'sp-123', mergedSpotifyId: 'sp-other' },
      expect.any(String),
    );
    warn.mockRestore();
  });
});
