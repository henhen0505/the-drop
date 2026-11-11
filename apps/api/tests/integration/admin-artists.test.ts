import { describe, expect, it, vi, beforeEach } from 'vitest';
import supertest from 'supertest';

vi.mock('../../src/middleware/rate-limit', () => import('../helpers/no-rate-limit'));

vi.mock('../../src/modules/venues/venue.service', () => ({
  listVenues: vi.fn(),
  getVenue: vi.fn(),
}));

vi.mock('../../src/modules/events/event.service', () => ({
  listEvents: vi.fn(),
  getEvent: vi.fn(),
  getEventsByArtist: vi.fn(),
  getEventsByVenue: vi.fn(),
}));

vi.mock('../../src/modules/artists/artist.service', () => ({
  listArtists: vi.fn(),
  getArtist: vi.fn(),
  followArtist: vi.fn(),
  unfollowArtist: vi.fn(),
  getFollowedArtists: vi.fn(),
}));

vi.mock('../../src/modules/artists/ingestion.service', () => ({
  ingestBySpotifyId: vi.fn(),
  searchAndIngest: vi.fn(),
}));

vi.mock('../../src/modules/users/user.service', () => ({
  getProfile: vi.fn(),
  updateProfile: vi.fn(),
  getGenrePreferences: vi.fn(),
  setGenrePreferences: vi.fn(),
  getNotificationPreferences: vi.fn(),
  updateNotificationPreferences: vi.fn(),
}));

vi.mock('../../src/modules/auth/auth.service', () => ({
  registerUser: vi.fn(),
  loginUser: vi.fn(),
  rotateRefreshToken: vi.fn(),
  revokeRefreshToken: vi.fn(),
  revokeAllUserTokens: vi.fn(),
  loginOrRegisterWithGoogle: vi.fn(),
  requestPasswordReset: vi.fn(),
  resetPassword: vi.fn(),
  signAccessToken: vi.fn(),
  verifyAccessToken: vi.fn(),
}));

vi.mock('../../src/modules/admin/dedup.service', () => ({
  listCandidates: vi.fn(),
  resolveCandidate: vi.fn(),
}));

vi.mock('../../src/modules/admin/sync.service', () => ({
  syncTicketmaster: vi.fn(),
  getSyncStatus: vi.fn(),
}));

vi.mock('../../src/modules/genres/genre.service', () => ({ listGenreTree: vi.fn() }));

vi.mock('../../src/modules/search/search.service', () => ({
  search: vi.fn(),
  autocomplete: vi.fn(),
}));

vi.mock('../../src/modules/events/user-event-state.service', () => ({
  setEventState: vi.fn(),
  removeEventState: vi.fn(),
  listMyRaves: vi.fn(),
}));

vi.mock('../../src/modules/events/similar-events.service', () => ({
  getSimilarEvents: vi.fn(),
}));

vi.mock('../../src/modules/recommendations/recommendation.service', () => ({
  getRecommendations: vi.fn(),
}));

vi.mock('../../src/modules/submissions/submission.service', () => ({
  createSubmission: vi.fn(),
  listMySubmissions: vi.fn(),
}));

vi.mock('../../src/modules/admin/submission-review.service', () => ({
  listSubmissions: vi.fn(),
  reviewSubmission: vi.fn(),
}));

vi.mock('../../src/modules/admin/admin-event.service', () => ({
  listAdminEvents: vi.fn(),
  getAdminEvent: vi.fn(),
  createAdminEvent: vi.fn(),
  updateAdminEvent: vi.fn(),
  deleteAdminEvent: vi.fn(),
}));

vi.mock('../../src/modules/admin/event-merge.service', () => ({
  mergeEvents: vi.fn(),
}));

vi.mock('../../src/modules/notifications/notification.service', () => ({
  listNotifications: vi.fn(),
  markRead: vi.fn(),
  markAllRead: vi.fn(),
}));

vi.mock('../../src/modules/admin/admin-user.service', () => ({
  listAdminUsers: vi.fn(),
  getAdminUser: vi.fn(),
  updateUserRole: vi.fn(),
}));

vi.mock('../../src/modules/admin/admin-artist.service', () => ({
  listAdminArtists: vi.fn(),
  getAdminArtist: vi.fn(),
  createAdminArtist: vi.fn(),
  updateAdminArtist: vi.fn(),
  deleteAdminArtist: vi.fn(),
}));

vi.mock('../../src/modules/users/current-role', () => ({ getCurrentRole: vi.fn() }));

import { createApp } from '../../src/app';
import * as currentRole from '../../src/modules/users/current-role';
import * as authService from '../../src/modules/auth/auth.service';
import * as artistService from '../../src/modules/admin/admin-artist.service';
import { ConflictError, NotFoundError } from '../../src/utils/errors';

const app = createApp();
const AUTH_HEADER = 'Bearer valid-token';
const ADMIN_ID = '99999999-9999-4999-8999-999999999999';
const ARTIST_ID = '11111111-1111-4111-8111-111111111111';
const TOKEN = '2026-11-10T12:00:00.123456Z';

type Role = 'USER' | 'PROMOTER' | 'ADMIN';

function actingAs(role: Role, dbRole: Role = role): void {
  vi.mocked(currentRole.getCurrentRole).mockResolvedValue(dbRole);
  vi.mocked(authService.verifyAccessToken).mockReturnValue({
    sub: ADMIN_ID,
    email: 'a@test.com',
    role,
  });
}

const DETAIL = {
  id: ARTIST_ID,
  name: 'Rezz',
  slug: 'rezz',
  imageUrl: null,
  bio: null,
  spotifyId: null,
  lastfmId: null,
  musicbrainzId: null,
  spotifyUrl: null,
  soundcloudUrl: null,
  appleMusicUrl: null,
  genres: [],
  primarySource: 'ADMIN' as const,
  confidence: 'ADMIN_VERIFIED' as const,
  fieldProvenance: { name: 'ADMIN' as const },
  lockedFields: ['name' as const],
  followerCount: 0,
  eventCount: 0,
  upcomingEventCount: 0,
  lastVerifiedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: TOKEN,
};

const BASE = '/api/v1/admin/artists';
const ROUTES = [
  { method: 'get', path: BASE },
  { method: 'get', path: `${BASE}/${ARTIST_ID}` },
  { method: 'post', path: BASE },
  { method: 'patch', path: `${BASE}/${ARTIST_ID}` },
  { method: 'delete', path: `${BASE}/${ARTIST_ID}` },
] as const;

function call(method: (typeof ROUTES)[number]['method'], path: string) {
  const req = supertest(app)[method](path).set('Authorization', AUTH_HEADER);
  return method === 'post' || method === 'patch' ? req.send({ name: 'Rezz', bio: 'x' }) : req;
}

function expectNoServiceCall(): void {
  for (const fn of Object.values(artistService)) expect(fn).not.toHaveBeenCalled();
}

describe('guards on every /admin/artists route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(ROUTES)('$method $path: 401 without a token', async ({ method, path }) => {
    const res = await supertest(app)[method](path).send({});
    expect(res.status).toBe(401);
    expectNoServiceCall();
  });

  it.each(ROUTES)(
    '$method $path: 403 for USER and PROMOTER tokens, with no DB role read',
    async ({ method, path }) => {
      for (const role of ['USER', 'PROMOTER'] as const) {
        actingAs(role);
        expect((await call(method, path)).status).toBe(403);
      }
      expect(currentRole.getCurrentRole).not.toHaveBeenCalled();
      expectNoServiceCall();
    },
  );

  it.each(ROUTES)(
    '$method $path: 403 for an ADMIN token whose DB role is now USER',
    async ({ method, path }) => {
      actingAs('ADMIN', 'USER');
      expect((await call(method, path)).status).toBe(403);
      expect(currentRole.getCurrentRole).toHaveBeenCalledWith(ADMIN_ID);
      expectNoServiceCall();
    },
  );
});

describe('GET /api/v1/admin/artists', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns { data, cursor } and passes the filters through', async () => {
    vi.mocked(artistService.listAdminArtists).mockResolvedValue({ data: [], cursor: 'next' });

    const res = await supertest(app)
      .get(`${BASE}?q=rezz&confidence=UNVERIFIED&hasSpotify=false&limit=5&cursor=abc`)
      .set('Authorization', AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [], cursor: 'next' });
    expect(artistService.listAdminArtists).toHaveBeenCalledWith({
      q: 'rezz',
      confidence: 'UNVERIFIED',
      hasSpotify: false,
      limit: 5,
      cursor: 'abc',
    });
  });

  it('400s on a bad confidence, hasSpotify or limit', async () => {
    for (const query of ['confidence=nope', 'hasSpotify=maybe', 'limit=0', 'limit=101']) {
      const res = await supertest(app).get(`${BASE}?${query}`).set('Authorization', AUTH_HEADER);
      expect(res.status).toBe(400);
    }
    expect(artistService.listAdminArtists).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/admin/artists/:id', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns the detail as { data }', async () => {
    vi.mocked(artistService.getAdminArtist).mockResolvedValue(DETAIL);
    const res = await supertest(app).get(`${BASE}/${ARTIST_ID}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      id: ARTIST_ID,
      updatedAt: TOKEN,
      lockedFields: ['name'],
    });
  });

  it('400s on a non-uuid id and 404s on an unknown artist', async () => {
    expect(
      (await supertest(app).get(`${BASE}/nope`).set('Authorization', AUTH_HEADER)).status,
    ).toBe(400);

    vi.mocked(artistService.getAdminArtist).mockRejectedValue(
      new NotFoundError('Artist not found'),
    );
    const res = await supertest(app).get(`${BASE}/${ARTIST_ID}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});

describe('POST /api/v1/admin/artists', () => {
  const post = (body: object) =>
    supertest(app).post(BASE).set('Authorization', AUTH_HEADER).send(body);

  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('201s with { data } and takes the actor from the token, not the body', async () => {
    vi.mocked(artistService.createAdminArtist).mockResolvedValue(DETAIL);

    const res = await post({ name: ' Rezz ', adminId: 'someone-else', genreIds: [] });

    expect(res.status).toBe(201);
    expect(res.body.data.id).toBe(ARTIST_ID);
    expect(artistService.createAdminArtist).toHaveBeenCalledWith(ADMIN_ID, {
      name: 'Rezz',
      genreIds: [],
    });
  });

  it('400s on a missing name, a bad slug, a bad Spotify id and a javascript: url', async () => {
    for (const body of [
      {},
      { name: 'Rezz', slug: 'Not A Slug' },
      { name: 'Rezz', spotifyId: 'short' },
      { name: 'Rezz', imageUrl: 'javascript:alert(1)' },
    ]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(artistService.createAdminArtist).not.toHaveBeenCalled();
  });

  it('409s with the duplicate-name details in the error envelope', async () => {
    const details = { reason: 'DUPLICATE_NAME', matches: [{ id: ARTIST_ID, name: 'Rezz' }] };
    vi.mocked(artistService.createAdminArtist).mockRejectedValue(
      new ConflictError('Another artist has the same name or slug', details),
    );

    const res = await post({ name: 'Rezz' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', details });
  });
});

describe('PATCH /api/v1/admin/artists/:id', () => {
  const patch = (body: object, id = ARTIST_ID) =>
    supertest(app).patch(`${BASE}/${id}`).set('Authorization', AUTH_HEADER).send(body);

  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns { data }, keeps the microsecond token as text, and passes null through', async () => {
    vi.mocked(artistService.updateAdminArtist).mockResolvedValue(DETAIL);

    const res = await patch({ expectedUpdatedAt: TOKEN, bio: null, unlockFields: ['imageUrl'] });

    expect(res.status).toBe(200);
    expect(artistService.updateAdminArtist).toHaveBeenCalledWith(ADMIN_ID, ARTIST_ID, {
      expectedUpdatedAt: TOKEN,
      bio: null,
      unlockFields: ['imageUrl'],
    });
  });

  it('400s without expectedUpdatedAt, with no change, with a set-and-unlocked field, and on a bad id', async () => {
    expect((await patch({ bio: 'x' })).status).toBe(400);
    expect((await patch({ expectedUpdatedAt: TOKEN })).status).toBe(400);
    expect(
      (await patch({ expectedUpdatedAt: TOKEN, bio: 'x', unlockFields: ['bio'] })).status,
    ).toBe(400);
    expect((await patch({ expectedUpdatedAt: TOKEN, bio: 'x' }, 'nope')).status).toBe(400);
    expect(artistService.updateAdminArtist).not.toHaveBeenCalled();
  });

  it('404s for an unknown artist', async () => {
    vi.mocked(artistService.updateAdminArtist).mockRejectedValue(
      new NotFoundError('Artist not found'),
    );
    expect((await patch({ expectedUpdatedAt: TOKEN, bio: 'x' })).status).toBe(404);
  });

  it('409s STALE with the current updatedAt in details', async () => {
    const details = { reason: 'STALE', updatedAt: '2026-11-10T12:00:01.000001Z' };
    vi.mocked(artistService.updateAdminArtist).mockRejectedValue(
      new ConflictError('This artist changed since you opened it', details),
    );

    const res = await patch({ expectedUpdatedAt: TOKEN, bio: 'x' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', details });
  });
});

describe('DELETE /api/v1/admin/artists/:id', () => {
  const del = (id = ARTIST_ID) =>
    supertest(app).delete(`${BASE}/${id}`).set('Authorization', AUTH_HEADER);

  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('204s with an empty body', async () => {
    vi.mocked(artistService.deleteAdminArtist).mockResolvedValue();
    const res = await del();
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(artistService.deleteAdminArtist).toHaveBeenCalledWith(ADMIN_ID, ARTIST_ID);
  });

  it('400s on a bad id, 404s on an unknown artist, and 409s with the reference counts', async () => {
    expect((await del('nope')).status).toBe(400);

    vi.mocked(artistService.deleteAdminArtist).mockRejectedValueOnce(
      new NotFoundError('Artist not found'),
    );
    expect((await del()).status).toBe(404);

    const details = { eventCount: 2, followerCount: 5 };
    vi.mocked(artistService.deleteAdminArtist).mockRejectedValueOnce(
      new ConflictError('This artist is still referenced', details),
    );
    const res = await del();
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', details });
  });
});
