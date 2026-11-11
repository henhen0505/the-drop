import { describe, expect, it } from 'vitest';
import type { MergedArtistData } from '../../../../src/modules/artists/ingestion.service';
import {
  ARTIST_PROVENANCE_KEYS,
  planArtistRefresh,
  type ExistingArtistForRefresh,
} from '../../../../src/modules/artists/artist-provenance';
import {
  LOCKABLE_ARTIST_FIELDS,
  applyPatchProvenance,
  createProvenance,
  lockedFields,
} from '../../../../src/modules/admin/admin-artist-provenance';

describe('LOCKABLE_ARTIST_FIELDS', () => {
  it('is the refresh key list minus the lookup ids, plus the two link fields refresh never writes', () => {
    expect([...LOCKABLE_ARTIST_FIELDS].sort()).toEqual(
      [
        'appleMusicUrl',
        'bio',
        'genres',
        'imageUrl',
        'musicbrainzId',
        'name',
        'soundcloudUrl',
        'spotifyUrl',
      ].sort(),
    );
    expect(LOCKABLE_ARTIST_FIELDS).not.toContain('spotifyId');
    expect(LOCKABLE_ARTIST_FIELDS).not.toContain('lastfmId');
  });

  it('only borrows keys that exist in the refresh key list', () => {
    const borrowed = LOCKABLE_ARTIST_FIELDS.filter(
      (f) => f !== 'soundcloudUrl' && f !== 'appleMusicUrl',
    );
    for (const key of borrowed) expect(ARTIST_PROVENANCE_KEYS).toContain(key);
  });
});

describe('createProvenance', () => {
  it('stamps name always, and nothing else for a name-only body', () => {
    expect(createProvenance({ name: 'Rezz' })).toEqual({ name: 'ADMIN' });
  });

  it('stamps every lockable field present in the body', () => {
    expect(
      createProvenance({
        name: 'Rezz',
        bio: 'b',
        imageUrl: 'https://i',
        spotifyUrl: 'https://s',
        soundcloudUrl: 'https://sc',
        appleMusicUrl: 'https://am',
        musicbrainzId: '11111111-1111-4111-8111-111111111111',
        genreIds: ['g1'],
      }),
    ).toEqual({
      name: 'ADMIN',
      bio: 'ADMIN',
      imageUrl: 'ADMIN',
      spotifyUrl: 'ADMIN',
      soundcloudUrl: 'ADMIN',
      appleMusicUrl: 'ADMIN',
      musicbrainzId: 'ADMIN',
      genres: 'ADMIN',
    });
  });

  it('does not stamp genres for an empty list, and never stamps spotifyId', () => {
    const fp = createProvenance({ name: 'Rezz', genreIds: [], spotifyId: 'x'.repeat(22) });
    expect(fp).toEqual({ name: 'ADMIN' });
  });

  it('only emits lockable keys (typo guard)', () => {
    const fp = createProvenance({
      name: 'n',
      bio: 'b',
      imageUrl: 'i',
      spotifyUrl: 's',
      soundcloudUrl: 'c',
      appleMusicUrl: 'a',
      musicbrainzId: 'm',
      genreIds: ['g'],
    });
    for (const key of Object.keys(fp)) {
      expect(LOCKABLE_ARTIST_FIELDS as readonly string[]).toContain(key);
    }
  });
});

describe('applyPatchProvenance', () => {
  it('stamps only the changed fields and keeps every other key', () => {
    expect(
      applyPatchProvenance({ name: 'SPOTIFY', bio: 'LASTFM', lastfmId: 'LASTFM' }, ['bio'], []),
    ).toEqual({ name: 'SPOTIFY', bio: 'ADMIN', lastfmId: 'LASTFM' });
  });

  it('does not mutate its input', () => {
    const fp = { name: 'SPOTIFY' } as const;
    applyPatchProvenance(fp, ['name'], []);
    expect(fp).toEqual({ name: 'SPOTIFY' });
  });

  it('unlock removes an ADMIN key and leaves a source-owned key alone', () => {
    expect(
      applyPatchProvenance({ bio: 'ADMIN', imageUrl: 'SPOTIFY' }, [], ['bio', 'imageUrl']),
    ).toEqual({ imageUrl: 'SPOTIFY' });
  });

  it('with nothing changed or unlocked returns an equal object', () => {
    expect(applyPatchProvenance({ name: 'ADMIN' }, [], [])).toEqual({ name: 'ADMIN' });
  });
});

describe('lockedFields', () => {
  it('returns lockable fields whose key is exactly ADMIN', () => {
    expect(lockedFields({ name: 'ADMIN', bio: 'LASTFM', genres: 'ADMIN' })).toEqual([
      'name',
      'genres',
    ]);
  });

  it('ignores ADMIN on keys that are not lockable', () => {
    expect(lockedFields({ spotifyId: 'ADMIN', lastfmId: 'ADMIN' })).toEqual([]);
  });

  it('is empty for empty provenance, however the row was created', () => {
    expect(lockedFields({})).toEqual([]);
  });
});

describe('create, then planArtistRefresh', () => {
  const merged: MergedArtistData = {
    name: 'Spotify Name',
    imageUrl: 'https://img/new.jpg',
    bio: 'lastfm bio',
    spotifyId: 'x'.repeat(22),
    lastfmId: 'Spotify Name',
    musicbrainzId: '22222222-2222-4222-8222-222222222222',
    spotifyUrl: 'https://open.spotify.com/artist/x',
    primarySource: 'SPOTIFY',
    confidence: 'TRUSTED_SOURCE',
    fieldProvenance: {
      name: 'SPOTIFY',
      imageUrl: 'SPOTIFY',
      bio: 'LASTFM',
      spotifyUrl: 'SPOTIFY',
      musicbrainzId: 'LASTFM',
      lastfmId: 'LASTFM',
      spotifyId: 'SPOTIFY',
    },
    externalTags: [],
  };

  function existingAfterCreate(input: Parameters<typeof createProvenance>[0]) {
    const existing: ExistingArtistForRefresh = {
      name: input.name,
      bio: input.bio ?? null,
      imageUrl: input.imageUrl ?? null,
      spotifyUrl: input.spotifyUrl ?? null,
      musicbrainzId: input.musicbrainzId ?? null,
      lastfmId: null,
      primarySource: 'ADMIN',
      confidence: 'ADMIN_VERIFIED',
      fieldProvenance: createProvenance(input),
    };
    return existing;
  }

  it('keeps what the admin supplied and refreshes what the body left out', () => {
    const plan = planArtistRefresh(
      existingAfterCreate({ name: 'Admin Name', bio: 'admin bio', genreIds: ['g1'] }),
      merged,
      ['g2'],
      { preserveOnNull: true },
    );

    expect([...plan.skippedLocked].sort()).toEqual(['bio', 'name']);
    expect(plan.columns).not.toHaveProperty('name');
    expect(plan.columns).not.toHaveProperty('bio');
    expect(plan.columns).toMatchObject({
      imageUrl: 'https://img/new.jpg',
      spotifyUrl: 'https://open.spotify.com/artist/x',
      primarySource: 'ADMIN',
      confidence: 'ADMIN_VERIFIED',
    });
    expect(plan.replaceGenres).toBe(false);
    expect(plan.fieldProvenance).toMatchObject({
      name: 'ADMIN',
      bio: 'ADMIN',
      genres: 'ADMIN',
      imageUrl: 'SPOTIFY',
      spotifyUrl: 'SPOTIFY',
    });
  });

  it('treats a name-only create as locking only the name', () => {
    const plan = planArtistRefresh(existingAfterCreate({ name: 'Admin Name' }), merged, ['g2'], {
      preserveOnNull: true,
    });
    expect(plan.skippedLocked).toEqual(['name']);
    expect(plan.columns.bio).toBe('lastfm bio');
    expect(plan.replaceGenres).toBe(true);
  });

  it('after unlocking bio, the next refresh writes it', () => {
    const created = existingAfterCreate({ name: 'Admin Name', bio: 'admin bio' });
    created.fieldProvenance = applyPatchProvenance(created.fieldProvenance, [], ['bio']);
    const plan = planArtistRefresh(created, merged, [], { preserveOnNull: true });
    expect(plan.skippedLocked).toEqual(['name']);
    expect(plan.columns.bio).toBe('lastfm bio');
  });
});
