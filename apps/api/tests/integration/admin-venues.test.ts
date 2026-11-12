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

vi.mock('../../src/modules/admin/admin-venue.service', () => ({
  listAdminVenues: vi.fn(),
  getAdminVenue: vi.fn(),
  createAdminVenue: vi.fn(),
  updateAdminVenue: vi.fn(),
  deleteAdminVenue: vi.fn(),
}));

vi.mock('../../src/modules/users/current-role', () => ({ getCurrentRole: vi.fn() }));

import { createApp } from '../../src/app';
import * as currentRole from '../../src/modules/users/current-role';
import * as authService from '../../src/modules/auth/auth.service';
import * as venueService from '../../src/modules/admin/admin-venue.service';
import { ConflictError, NotFoundError } from '../../src/utils/errors';

const app = createApp();
const AUTH_HEADER = 'Bearer valid-token';
const ADMIN_ID = '99999999-9999-4999-8999-999999999999';
const VENUE_ID = '11111111-1111-4111-8111-111111111111';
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
  primarySource: 'ADMIN' as const,
  sourceUrl: null,
  confidence: 'ADMIN_VERIFIED' as const,
  fieldProvenance: { name: 'ADMIN' as const },
  lockedFields: ['name' as const],
  eventCount: 0,
  upcomingEventCount: 0,
  submissionCount: 0,
  lastVerifiedAt: null,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: TOKEN,
};

const BASE = '/api/v1/admin/venues';
const ROUTES = [
  { method: 'get', path: BASE },
  { method: 'get', path: `${BASE}/${VENUE_ID}` },
  { method: 'post', path: BASE },
  { method: 'patch', path: `${BASE}/${VENUE_ID}` },
  { method: 'delete', path: `${BASE}/${VENUE_ID}` },
] as const;

function call(method: (typeof ROUTES)[number]['method'], path: string) {
  const req = supertest(app)[method](path).set('Authorization', AUTH_HEADER);
  return method === 'post' || method === 'patch'
    ? req.send({ name: 'Brooklyn Mirage', city: 'Brooklyn' })
    : req;
}

function expectNoServiceCall(): void {
  for (const fn of Object.values(venueService)) expect(fn).not.toHaveBeenCalled();
}

describe('guards on every /admin/venues route', () => {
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

describe('GET /api/v1/admin/venues', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns { data, cursor } and passes the filters through', async () => {
    vi.mocked(venueService.listAdminVenues).mockResolvedValue({ data: [], cursor: 'next' });

    const res = await supertest(app)
      .get(`${BASE}?q=mirage&city=Brooklyn&state=ny&missing=coordinates&limit=5&cursor=abc`)
      .set('Authorization', AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [], cursor: 'next' });
    expect(venueService.listAdminVenues).toHaveBeenCalledWith({
      q: 'mirage',
      city: 'Brooklyn',
      state: 'NY',
      missing: 'coordinates',
      limit: 5,
      cursor: 'abc',
    });
  });

  it('400s on a bad missing filter or limit', async () => {
    for (const query of ['missing=address', 'limit=0', 'limit=101']) {
      const res = await supertest(app).get(`${BASE}?${query}`).set('Authorization', AUTH_HEADER);
      expect(res.status).toBe(400);
    }
    expect(venueService.listAdminVenues).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/admin/venues/:id', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns the detail as { data }', async () => {
    vi.mocked(venueService.getAdminVenue).mockResolvedValue(DETAIL);
    const res = await supertest(app).get(`${BASE}/${VENUE_ID}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ id: VENUE_ID, updatedAt: TOKEN, submissionCount: 0 });
  });

  it('400s on a non-uuid id and 404s on an unknown venue', async () => {
    expect(
      (await supertest(app).get(`${BASE}/nope`).set('Authorization', AUTH_HEADER)).status,
    ).toBe(400);

    vi.mocked(venueService.getAdminVenue).mockRejectedValue(new NotFoundError('Venue not found'));
    const res = await supertest(app).get(`${BASE}/${VENUE_ID}`).set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });
});

describe('POST /api/v1/admin/venues', () => {
  const post = (body: object) =>
    supertest(app).post(BASE).set('Authorization', AUTH_HEADER).send(body);

  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('201s with { data } and uppercases the state', async () => {
    vi.mocked(venueService.createAdminVenue).mockResolvedValue(DETAIL);

    const res = await post({ name: ' Brooklyn Mirage ', city: 'Brooklyn', state: 'ny' });

    expect(res.status).toBe(201);
    expect(res.body.data.id).toBe(VENUE_ID);
    expect(venueService.createAdminVenue).toHaveBeenCalledWith(ADMIN_ID, {
      name: 'Brooklyn Mirage',
      city: 'Brooklyn',
      state: 'NY',
    });
  });

  it('400s on a missing city, a half coordinate pair, a bad zone, a javascript: url, and Ticketmaster or SeatGeek ids', async () => {
    const base = { name: 'Brooklyn Mirage', city: 'Brooklyn' };
    for (const body of [
      { name: 'Brooklyn Mirage' },
      { ...base, latitude: 40.7 },
      { ...base, timezone: 'Mars/Olympus' },
      { ...base, imageUrl: 'javascript:alert(1)' },
      { ...base, ticketmasterId: 'KovZpZA' },
      { ...base, seatgeekId: '123' },
      { ...base, adminId: 'someone-else' },
    ]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(venueService.createAdminVenue).not.toHaveBeenCalled();
  });

  it('409s with the duplicate-venue details in the error envelope', async () => {
    const details = {
      reason: 'DUPLICATE_VENUE',
      matches: [{ id: VENUE_ID, name: 'Brooklyn Mirage', city: 'Brooklyn', similarity: 1 }],
    };
    vi.mocked(venueService.createAdminVenue).mockRejectedValue(
      new ConflictError('Another venue in this city has a very similar name', details),
    );

    const res = await post({ name: 'Brooklyn Mirage', city: 'Brooklyn' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', details });
  });
});

describe('PATCH /api/v1/admin/venues/:id', () => {
  const patch = (body: object, id = VENUE_ID) =>
    supertest(app).patch(`${BASE}/${id}`).set('Authorization', AUTH_HEADER).send(body);

  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns { data }, keeps the microsecond token as text, and passes null through', async () => {
    vi.mocked(venueService.updateAdminVenue).mockResolvedValue(DETAIL);

    const res = await patch({
      expectedUpdatedAt: TOKEN,
      address: null,
      timezone: 'America/Chicago',
    });

    expect(res.status).toBe(200);
    expect(venueService.updateAdminVenue).toHaveBeenCalledWith(ADMIN_ID, VENUE_ID, {
      expectedUpdatedAt: TOKEN,
      address: null,
      timezone: 'America/Chicago',
    });
  });

  it('400s without expectedUpdatedAt, with no change, with mixed null coordinates, with an external id, and on a bad id', async () => {
    expect((await patch({ address: 'x' })).status).toBe(400);
    expect((await patch({ expectedUpdatedAt: TOKEN })).status).toBe(400);
    expect(
      (await patch({ expectedUpdatedAt: TOKEN, latitude: null, longitude: -73.9 })).status,
    ).toBe(400);
    expect((await patch({ expectedUpdatedAt: TOKEN, ticketmasterId: 'x' })).status).toBe(400);
    expect((await patch({ expectedUpdatedAt: TOKEN, address: 'x' }, 'nope')).status).toBe(400);
    expect(venueService.updateAdminVenue).not.toHaveBeenCalled();
  });

  it('404s for an unknown venue', async () => {
    vi.mocked(venueService.updateAdminVenue).mockRejectedValue(
      new NotFoundError('Venue not found'),
    );
    expect((await patch({ expectedUpdatedAt: TOKEN, address: 'x' })).status).toBe(404);
  });

  it('409s STALE with the current updatedAt in details', async () => {
    const details = { reason: 'STALE', updatedAt: '2026-11-10T12:00:01.000001Z' };
    vi.mocked(venueService.updateAdminVenue).mockRejectedValue(
      new ConflictError('This venue changed since you opened it', details),
    );

    const res = await patch({ expectedUpdatedAt: TOKEN, address: 'x' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', details });
  });
});

describe('DELETE /api/v1/admin/venues/:id', () => {
  const del = (id = VENUE_ID) =>
    supertest(app).delete(`${BASE}/${id}`).set('Authorization', AUTH_HEADER);

  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('204s with an empty body', async () => {
    vi.mocked(venueService.deleteAdminVenue).mockResolvedValue();
    const res = await del();
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(venueService.deleteAdminVenue).toHaveBeenCalledWith(ADMIN_ID, VENUE_ID);
  });

  it('400s on a bad id, 404s on an unknown venue, and 409s with the reference counts', async () => {
    expect((await del('nope')).status).toBe(400);

    vi.mocked(venueService.deleteAdminVenue).mockRejectedValueOnce(
      new NotFoundError('Venue not found'),
    );
    expect((await del()).status).toBe(404);

    const details = { eventCount: 2, submissionCount: 5 };
    vi.mocked(venueService.deleteAdminVenue).mockRejectedValueOnce(
      new ConflictError('This venue is still referenced', details),
    );
    const res = await del();
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'CONFLICT', details });
  });
});
