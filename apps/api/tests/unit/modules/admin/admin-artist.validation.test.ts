import { describe, expect, it } from 'vitest';
import {
  createAdminArtistSchema,
  listAdminArtistsSchema,
  updateAdminArtistSchema,
} from '../../../../src/modules/admin/admin-artist.validation';
import { slugParam } from '../../../../src/utils/slug';

const SPOTIFY_ID = 'a'.repeat(22);
const MBID = '55555555-5555-4555-8555-555555555555';
const TOKEN = '2026-11-10T12:00:00.123456Z';

const create = (body: unknown) => createAdminArtistSchema.body.safeParse(body);
const update = (body: unknown) => updateAdminArtistSchema.body.safeParse(body);

describe('slugParam', () => {
  it.each(['rezz', 'boris-brejcha', 'a1-b2'])('accepts %s', (slug) => {
    expect(slugParam.safeParse(slug).success).toBe(true);
  });

  it.each([
    'Rezz',
    'two--hyphens',
    '-leading',
    'trailing-',
    'has space',
    'x'.repeat(201),
    '',
    '123e4567-e89b-12d3-a456-426614174000',
  ])('rejects %j', (slug) => {
    expect(slugParam.safeParse(slug).success).toBe(false);
  });
});

describe('createAdminArtistSchema', () => {
  it('accepts a name alone and trims it', () => {
    const parsed = create({ name: '  Rezz  ' });
    expect(parsed.success && parsed.data.name).toBe('Rezz');
  });

  it('requires a name of 1 to 200 characters', () => {
    expect(create({}).success).toBe(false);
    expect(create({ name: '   ' }).success).toBe(false);
    expect(create({ name: 'x'.repeat(201) }).success).toBe(false);
    expect(create({ name: 'x'.repeat(200) }).success).toBe(true);
  });

  it('rejects an empty optional string instead of letting it be stamped', () => {
    expect(create({ name: 'Rezz', bio: '' }).success).toBe(false);
    expect(create({ name: 'Rezz', bio: '   ' }).success).toBe(false);
  });

  it('rejects null on create (null only means "clear" on edit)', () => {
    expect(create({ name: 'Rezz', bio: null }).success).toBe(false);
  });

  it('bounds the bio at 10000 characters', () => {
    expect(create({ name: 'Rezz', bio: 'x'.repeat(10000) }).success).toBe(true);
    expect(create({ name: 'Rezz', bio: 'x'.repeat(10001) }).success).toBe(false);
  });

  it('checks the Spotify id format', () => {
    expect(create({ name: 'Rezz', spotifyId: SPOTIFY_ID }).success).toBe(true);
    expect(create({ name: 'Rezz', spotifyId: 'short' }).success).toBe(false);
    expect(create({ name: 'Rezz', spotifyId: `${'a'.repeat(21)}!` }).success).toBe(false);
  });

  it('lower-cases the MusicBrainz id and rejects a non-uuid', () => {
    const parsed = create({ name: 'Rezz', musicbrainzId: MBID.toUpperCase() });
    expect(parsed.success && parsed.data.musicbrainzId).toBe(MBID);
    expect(create({ name: 'Rezz', musicbrainzId: 'nope' }).success).toBe(false);
  });

  it.each(['imageUrl', 'spotifyUrl', 'soundcloudUrl', 'appleMusicUrl'])(
    'only allows http(s) for %s',
    (field) => {
      expect(create({ name: 'Rezz', [field]: 'https://example.com/x' }).success).toBe(true);
      expect(create({ name: 'Rezz', [field]: 'javascript:alert(1)' }).success).toBe(false);
      expect(create({ name: 'Rezz', [field]: 'data:text/html,hi' }).success).toBe(false);
    },
  );

  it('dedupes genreIds, caps them at 20, and requires uuids', () => {
    const id = '33333333-3333-4333-8333-333333333333';
    const parsed = create({ name: 'Rezz', genreIds: [id, id] });
    expect(parsed.success && parsed.data.genreIds).toEqual([id]);

    const many = Array.from(
      { length: 21 },
      (_, n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    );
    expect(create({ name: 'Rezz', genreIds: many }).success).toBe(false);
    expect(create({ name: 'Rezz', genreIds: ['nope'] }).success).toBe(false);
  });

  it('rejects a UUID-shaped slug', () => {
    expect(create({ name: 'Rezz', slug: '123e4567-e89b-12d3-a456-426614174000' }).success).toBe(
      false,
    );
  });
});

describe('updateAdminArtistSchema', () => {
  it('requires expectedUpdatedAt', () => {
    expect(update({ bio: 'x' }).success).toBe(false);
  });

  it('requires at least one field besides expectedUpdatedAt', () => {
    expect(update({ expectedUpdatedAt: TOKEN }).success).toBe(false);
    expect(update({ expectedUpdatedAt: TOKEN, bio: 'x' }).success).toBe(true);
  });

  it.each([
    TOKEN,
    '2026-11-10T12:00:00Z',
    '2026-11-10T12:00:00.123Z',
    '2026-11-10T14:00:00.123456+02:00',
  ])('accepts the timestamp %s', (token) => {
    expect(update({ expectedUpdatedAt: token, bio: 'x' }).success).toBe(true);
  });

  it.each([
    '0000-01-01T00:00:00Z',
    '2026-11-10T12:00:00+99:99',
    '2026-11-10T12:00:00+14:01',
    '2026-11-10T12:00:00-15:00',
  ])('rejects the timestamp %s that Postgres cannot cast', (token) => {
    expect(update({ expectedUpdatedAt: token, bio: 'x' }).success).toBe(false);
  });

  it.each([
    '0001-01-01T00:00:00Z',
    '9999-12-31T23:59:59Z',
    '2026-11-10T12:00:00+14:00',
    '2026-11-10T12:00:00-12:00',
  ])('accepts the edge timestamp %s', (token) => {
    expect(update({ expectedUpdatedAt: token, bio: 'x' }).success).toBe(true);
  });

  it.each(['yesterday', '2026-11-10', '2026-11-10T12:00:00.1234567Z', ''])(
    'rejects the timestamp %j',
    (token) => {
      expect(update({ expectedUpdatedAt: token, bio: 'x' }).success).toBe(false);
    },
  );

  it('keeps the timestamp as text so its microseconds survive', () => {
    const parsed = update({ expectedUpdatedAt: TOKEN, bio: 'x' });
    expect(parsed.success && parsed.data.expectedUpdatedAt).toBe(TOKEN);
  });

  it('accepts null to clear an optional field, but not for name or slug', () => {
    const body = {
      expectedUpdatedAt: TOKEN,
      bio: null,
      imageUrl: null,
      spotifyId: null,
      musicbrainzId: null,
      spotifyUrl: null,
      soundcloudUrl: null,
      appleMusicUrl: null,
    };
    expect(update(body).success).toBe(true);
    expect(update({ expectedUpdatedAt: TOKEN, name: null }).success).toBe(false);
    expect(update({ expectedUpdatedAt: TOKEN, slug: null }).success).toBe(false);
  });

  it('rejects an empty string for a clearable field: blanking is sent as null', () => {
    expect(update({ expectedUpdatedAt: TOKEN, bio: '' }).success).toBe(false);
  });

  it('accepts unlockFields from the lockable list, deduped, and rejects others', () => {
    const parsed = update({ expectedUpdatedAt: TOKEN, unlockFields: ['bio', 'bio', 'genres'] });
    expect(parsed.success && parsed.data.unlockFields).toEqual(['bio', 'genres']);

    expect(update({ expectedUpdatedAt: TOKEN, unlockFields: ['spotifyId'] }).success).toBe(false);
    expect(update({ expectedUpdatedAt: TOKEN, unlockFields: ['lastfmId'] }).success).toBe(false);
    expect(update({ expectedUpdatedAt: TOKEN, unlockFields: ['slug'] }).success).toBe(false);
  });

  it('rejects a field that is both set and handed back to sync', () => {
    expect(update({ expectedUpdatedAt: TOKEN, bio: 'x', unlockFields: ['bio'] }).success).toBe(
      false,
    );
    expect(update({ expectedUpdatedAt: TOKEN, bio: null, unlockFields: ['bio'] }).success).toBe(
      false,
    );
    expect(
      update({
        expectedUpdatedAt: TOKEN,
        genreIds: ['33333333-3333-4333-8333-333333333333'],
        unlockFields: ['genres'],
      }).success,
    ).toBe(false);
    expect(update({ expectedUpdatedAt: TOKEN, bio: 'x', unlockFields: ['name'] }).success).toBe(
      true,
    );
  });
});

describe('listAdminArtistsSchema', () => {
  const list = (query: unknown) => listAdminArtistsSchema.query.safeParse(query);

  it('parses hasSpotify as a real boolean, so "false" does not become true', () => {
    const off = list({ hasSpotify: 'false' });
    const on = list({ hasSpotify: 'true' });
    expect(off.success && off.data.hasSpotify).toBe(false);
    expect(on.success && on.data.hasSpotify).toBe(true);
    expect(list({ hasSpotify: 'maybe' }).success).toBe(false);
  });

  it('accepts only known confidence levels and bounded limits', () => {
    expect(list({ confidence: 'UNVERIFIED' }).success).toBe(true);
    expect(list({ confidence: 'nope' }).success).toBe(false);
    expect(list({ limit: '0' }).success).toBe(false);
    expect(list({ limit: '101' }).success).toBe(false);
    expect(list({ q: '   ' }).success).toBe(false);
  });
});
