import { describe, expect, it } from 'vitest';
import type { SourceType } from '@the-drop/types';
import {
  ARTIST_PROVENANCE_KEYS,
  FAIL_SOFT_FIELDS,
  planArtistRefresh,
  type ExistingArtistForRefresh,
} from '../../../../src/modules/artists/artist-provenance';
import type { MergedArtistData } from '../../../../src/modules/artists/ingestion.service';

function existing(overrides: Partial<ExistingArtistForRefresh> = {}): ExistingArtistForRefresh {
  return {
    name: 'Old Name',
    bio: 'old bio',
    imageUrl: 'https://old/img.jpg',
    spotifyUrl: 'https://old/spotify',
    musicbrainzId: '11111111-1111-1111-1111-111111111111',
    lastfmId: 'Old Name',
    primarySource: 'SPOTIFY',
    confidence: 'TRUSTED_SOURCE',
    fieldProvenance: {},
    ...overrides,
  };
}

function merged(overrides: Partial<MergedArtistData> = {}): MergedArtistData {
  return {
    name: 'New Name',
    imageUrl: 'https://new/img.jpg',
    bio: 'new bio',
    spotifyId: 'sp-1',
    lastfmId: 'New Name',
    musicbrainzId: '22222222-2222-2222-2222-222222222222',
    spotifyUrl: 'https://new/spotify',
    primarySource: 'SPOTIFY',
    confidence: 'TRUSTED_SOURCE',
    fieldProvenance: {
      name: 'SPOTIFY',
      imageUrl: 'SPOTIFY',
      bio: 'LASTFM',
      spotifyId: 'SPOTIFY',
      spotifyUrl: 'SPOTIFY',
      lastfmId: 'LASTFM',
      musicbrainzId: 'MUSICBRAINZ',
    },
    externalTags: [],
    ...overrides,
  };
}

const PRESERVE = { preserveOnNull: true };

describe('planArtistRefresh', () => {
  it("golden: no ADMIN fields and non-null data writes exactly today's columns", () => {
    const m = merged();
    const plan = planArtistRefresh(existing(), m, ['g1'], PRESERVE);

    expect(plan.columns).toEqual({
      name: m.name,
      imageUrl: m.imageUrl,
      bio: m.bio,
      lastfmId: m.lastfmId,
      musicbrainzId: m.musicbrainzId,
      spotifyUrl: m.spotifyUrl,
      primarySource: m.primarySource,
      confidence: m.confidence,
    });
    expect(plan.fieldProvenance).toEqual(m.fieldProvenance);
    expect(plan.replaceGenres).toBe(true);
    expect(plan.skippedLocked).toEqual([]);
    expect(plan.preservedNull).toEqual([]);
  });

  it('golden: UNVERIFIED and COMMUNITY artists are raised to TRUSTED_SOURCE as before', () => {
    for (const confidence of ['UNVERIFIED', 'COMMUNITY'] as const) {
      const plan = planArtistRefresh(existing({ confidence }), merged(), [], PRESERVE);
      expect(plan.columns.confidence).toBe('TRUSTED_SOURCE');
    }
  });

  it('never puts an ADMIN field in the SET, and keeps its ADMIN key', () => {
    const plan = planArtistRefresh(
      existing({ fieldProvenance: { name: 'ADMIN', bio: 'ADMIN', imageUrl: 'ADMIN' } }),
      merged(),
      [],
      PRESERVE,
    );

    expect(plan.columns).not.toHaveProperty('name');
    expect(plan.columns).not.toHaveProperty('bio');
    expect(plan.columns).not.toHaveProperty('imageUrl');
    expect(plan.skippedLocked.sort()).toEqual(['bio', 'imageUrl', 'name']);
    expect(plan.fieldProvenance).toMatchObject({ name: 'ADMIN', bio: 'ADMIN', imageUrl: 'ADMIN' });
    expect(plan.columns.spotifyUrl).toBe('https://new/spotify');
  });

  it('keeps ADMIN keys for fields ingestion does not write', () => {
    const plan = planArtistRefresh(
      existing({ fieldProvenance: { soundcloudUrl: 'ADMIN', genres: 'ADMIN' } }),
      merged(),
      ['g1'],
      PRESERVE,
    );

    expect(plan.fieldProvenance.soundcloudUrl).toBe('ADMIN');
    expect(plan.fieldProvenance.genres).toBe('ADMIN');
  });

  it('keeps an ADMIN key even when merged has none for that field', () => {
    const plan = planArtistRefresh(
      existing({ fieldProvenance: { bio: 'ADMIN' } }),
      merged({ bio: null, fieldProvenance: {} }),
      [],
      PRESERVE,
    );

    expect(plan.fieldProvenance.bio).toBe('ADMIN');
  });

  it('leaves genres alone when genres are ADMIN-locked, or when there are none to link', () => {
    const locked = planArtistRefresh(
      existing({ fieldProvenance: { genres: 'ADMIN' } }),
      merged(),
      ['g1'],
      PRESERVE,
    );
    const empty = planArtistRefresh(existing(), merged(), [], PRESERVE);

    expect(locked.replaceGenres).toBe(false);
    expect(empty.replaceGenres).toBe(false);
  });

  it('never downgrades confidence', () => {
    for (const confidence of ['ADMIN_VERIFIED', 'OFFICIAL'] as const) {
      const plan = planArtistRefresh(
        existing({ confidence }),
        merged({ confidence: 'UNVERIFIED' }),
        [],
        PRESERVE,
      );
      expect(plan.columns.confidence).toBe(confidence);
    }
  });

  it('keeps primarySource ADMIN, otherwise takes the merged one', () => {
    const admin = planArtistRefresh(existing({ primarySource: 'ADMIN' }), merged(), [], PRESERVE);
    const other = planArtistRefresh(existing({ primarySource: 'LASTFM' }), merged(), [], PRESERVE);

    expect(admin.columns.primarySource).toBe('ADMIN');
    expect(other.columns.primarySource).toBe('SPOTIFY');
  });

  describe('preserve-on-null only for fail-soft fields', () => {
    const nulls = merged({
      bio: null,
      lastfmId: null,
      musicbrainzId: null,
      fieldProvenance: {
        name: 'SPOTIFY',
        imageUrl: 'SPOTIFY',
        spotifyId: 'SPOTIFY',
        spotifyUrl: 'SPOTIFY',
      },
    });

    it('lists exactly bio, lastfmId and musicbrainzId as fail-soft', () => {
      expect([...FAIL_SOFT_FIELDS].sort()).toEqual(['bio', 'lastfmId', 'musicbrainzId']);
    });

    it('keeps existing bio, lastfmId and musicbrainzId and their provenance on null', () => {
      const prov: Record<string, SourceType> = {
        bio: 'LASTFM',
        lastfmId: 'LASTFM',
        musicbrainzId: 'MUSICBRAINZ',
      };
      const plan = planArtistRefresh(existing({ fieldProvenance: prov }), nulls, [], PRESERVE);

      expect(plan.columns).not.toHaveProperty('bio');
      expect(plan.columns).not.toHaveProperty('lastfmId');
      expect(plan.columns).not.toHaveProperty('musicbrainzId');
      expect(plan.preservedNull.sort()).toEqual(['bio', 'lastfmId', 'musicbrainzId']);
      expect(plan.fieldProvenance).toMatchObject(prov);
    });

    it('writes Spotify-owned nulls (name excluded: it is never null)', () => {
      const plan = planArtistRefresh(
        existing({ fieldProvenance: { imageUrl: 'SPOTIFY', spotifyUrl: 'SPOTIFY' } }),
        merged({ imageUrl: null, spotifyUrl: null, fieldProvenance: { name: 'SPOTIFY' } }),
        [],
        PRESERVE,
      );

      expect(plan.columns.imageUrl).toBeNull();
      expect(plan.columns.spotifyUrl).toBeNull();
      expect(plan.fieldProvenance).not.toHaveProperty('imageUrl');
      expect(plan.fieldProvenance).not.toHaveProperty('spotifyUrl');
      expect(plan.preservedNull).toEqual([]);
    });

    it('writes a fail-soft null when preserveOnNull is off, or when nothing is stored', () => {
      const off = planArtistRefresh(existing(), nulls, [], { preserveOnNull: false });
      const empty = planArtistRefresh(
        existing({ bio: null, lastfmId: null, musicbrainzId: null }),
        nulls,
        [],
        PRESERVE,
      );

      expect(off.columns.bio).toBeNull();
      expect(off.preservedNull).toEqual([]);
      expect(empty.columns.bio).toBeNull();
      expect(empty.preservedNull).toEqual([]);
    });
  });

  it('keeps the existing provenance key when merged has a non-null value but no key for it', () => {
    const plan = planArtistRefresh(
      existing({ fieldProvenance: { imageUrl: 'SPOTIFY' } }),
      merged({ imageUrl: 'https://new/img.jpg', fieldProvenance: {} }),
      [],
      PRESERVE,
    );

    expect(plan.columns.imageUrl).toBe('https://new/img.jpg');
    expect(plan.fieldProvenance.imageUrl).toBe('SPOTIFY');
  });

  it('exports the provenance keys the admin editor will lock on', () => {
    expect([...ARTIST_PROVENANCE_KEYS].sort()).toEqual(
      [
        'bio',
        'genres',
        'imageUrl',
        'lastfmId',
        'musicbrainzId',
        'name',
        'spotifyId',
        'spotifyUrl',
      ].sort(),
    );
  });

  it('never puts spotifyId in columns, and leaves an existing spotifyId provenance key alone', () => {
    const plan = planArtistRefresh(
      existing({ fieldProvenance: { spotifyId: 'SPOTIFY' } }),
      merged({ spotifyId: 'sp-other' }),
      [],
      PRESERVE,
    );

    expect(plan.columns).not.toHaveProperty('spotifyId');
    expect(plan.fieldProvenance.spotifyId).toBe('SPOTIFY');
  });

  it('stamps the spotifyId provenance key only when the artist has none', () => {
    const empty = planArtistRefresh(existing(), merged(), [], PRESERVE);
    const admin = planArtistRefresh(
      existing({ fieldProvenance: { spotifyId: 'ADMIN' } }),
      merged(),
      [],
      PRESERVE,
    );

    expect(empty.fieldProvenance.spotifyId).toBe('SPOTIFY');
    expect(admin.fieldProvenance.spotifyId).toBe('ADMIN');
    expect(admin.columns).not.toHaveProperty('spotifyId');
  });

  it('leaves an unchanged musicbrainzId out of columns, but still records its provenance', () => {
    const same = '22222222-2222-2222-2222-222222222222';
    const plan = planArtistRefresh(
      existing({ musicbrainzId: same, fieldProvenance: { musicbrainzId: 'LASTFM' } }),
      merged({ musicbrainzId: same }),
      [],
      PRESERVE,
    );

    expect(plan.columns).not.toHaveProperty('musicbrainzId');
    expect(plan.fieldProvenance.musicbrainzId).toBe('MUSICBRAINZ');
  });

  it('puts a changed musicbrainzId in columns', () => {
    const plan = planArtistRefresh(existing(), merged(), [], PRESERVE);

    expect(plan.columns.musicbrainzId).toBe('22222222-2222-2222-2222-222222222222');
  });
});
