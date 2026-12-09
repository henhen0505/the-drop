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
  createSignInLink: vi.fn(),
}));

vi.mock('../../src/modules/users/current-role', () => ({ getCurrentRole: vi.fn() }));

import { createApp } from '../../src/app';
import * as currentRole from '../../src/modules/users/current-role';
import * as authService from '../../src/modules/auth/auth.service';
import * as adminUserService from '../../src/modules/admin/admin-user.service';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  NotImplementedError,
  RateLimitedError,
  ServiceUnavailableError,
} from '../../src/utils/errors';

const app = createApp();
const AUTH_HEADER = 'Bearer valid-token';
const ADMIN_ID = '99999999-9999-4999-8999-999999999999';
const USER_ID = '11111111-1111-4111-8111-111111111111';

type Role = 'USER' | 'PROMOTER' | 'ADMIN';

function actingAs(role: Role, dbRole: Role = role): void {
  vi.mocked(currentRole.getCurrentRole).mockResolvedValue(dbRole);
  vi.mocked(authService.verifyAccessToken).mockReturnValue({
    sub: ADMIN_ID,
    email: 'a@test.com',
    role,
  });
}

const LIST_ITEM = {
  id: USER_ID,
  email: 'alex@example.com',
  displayName: 'Alex',
  avatarUrl: null,
  role: 'USER' as const,
  emailVerified: true,
  createdAt: new Date('2026-09-01T00:00:00Z'),
  roleChangedAt: null,
};

const DETAIL = {
  ...LIST_ITEM,
  role: 'PROMOTER' as const,
  roleChangedAt: new Date('2026-10-01T00:00:00Z'),
  authMethods: { password: true, google: false },
  submissions: { pending: 0, approved: 2, rejected: 0, merged: 0 },
  reports: { open: 0, resolved: 3, dismissed: 1 },
  promoterVetting: { threshold: 3, approvedSincePromotion: 2, vetted: false },
  roleHistory: [],
};

const ROUTES = [
  { method: 'get', path: '/api/v1/admin/users' },
  { method: 'get', path: `/api/v1/admin/users/${USER_ID}` },
  { method: 'put', path: `/api/v1/admin/users/${USER_ID}/role` },
  { method: 'post', path: `/api/v1/admin/users/${USER_ID}/device-enrolment` },
] as const;

function call(method: 'get' | 'put' | 'post', path: string) {
  const req = supertest(app)[method](path).set('Authorization', AUTH_HEADER);
  return method === 'put' ? req.send({ role: 'PROMOTER' }) : req;
}

function expectNoServiceCall(): void {
  expect(adminUserService.listAdminUsers).not.toHaveBeenCalled();
  expect(adminUserService.getAdminUser).not.toHaveBeenCalled();
  expect(adminUserService.updateUserRole).not.toHaveBeenCalled();
  expect(adminUserService.createSignInLink).not.toHaveBeenCalled();
}

describe('guards on every /admin/users route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(ROUTES)('$method $path: 401 without a token', async ({ method, path }) => {
    const res = await supertest(app)[method](path).send({ role: 'PROMOTER' });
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
    '$method $path: 403 for an ADMIN token whose DB role is no longer ADMIN',
    async ({ method, path }) => {
      actingAs('ADMIN', 'USER');
      expect((await call(method, path)).status).toBe(403);
      expect(currentRole.getCurrentRole).toHaveBeenCalledWith(ADMIN_ID);
      expectNoServiceCall();
    },
  );

  it.each(ROUTES)('$method $path: 401 when the admin row is gone', async ({ method, path }) => {
    actingAs('ADMIN');
    vi.mocked(currentRole.getCurrentRole).mockResolvedValue(null);
    expect((await call(method, path)).status).toBe(401);
    expectNoServiceCall();
  });
});

describe('GET /api/v1/admin/users', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns { data, cursor } and passes the filters through', async () => {
    vi.mocked(adminUserService.listAdminUsers).mockResolvedValue({
      data: [LIST_ITEM],
      cursor: 'next',
    });

    const res = await supertest(app)
      .get('/api/v1/admin/users?q=alex&role=PROMOTER&limit=5&cursor=abc')
      .set('Authorization', AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body.cursor).toBe('next');
    expect(res.body.data[0]).toMatchObject({ id: USER_ID, roleChangedAt: null });
    expect(adminUserService.listAdminUsers).toHaveBeenCalledWith({
      q: 'alex',
      role: 'PROMOTER',
      limit: 5,
      cursor: 'abc',
    });
  });

  it('400s on a bad role, limit or blank q', async () => {
    for (const query of ['role=OWNER', 'limit=0', 'limit=101', 'q=%20%20']) {
      const res = await supertest(app)
        .get(`/api/v1/admin/users?${query}`)
        .set('Authorization', AUTH_HEADER);
      expect(res.status).toBe(400);
    }
    expect(adminUserService.listAdminUsers).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/admin/users/:id', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns the user detail as { data }', async () => {
    vi.mocked(adminUserService.getAdminUser).mockResolvedValue(DETAIL);

    const res = await supertest(app)
      .get(`/api/v1/admin/users/${USER_ID}`)
      .set('Authorization', AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      id: USER_ID,
      authMethods: { password: true, google: false },
      promoterVetting: { threshold: 3, approvedSincePromotion: 2, vetted: false },
    });
    expect(res.body.data).not.toHaveProperty('passwordHash');
    expect(adminUserService.getAdminUser).toHaveBeenCalledWith(USER_ID);
  });

  it('400s on a non-uuid id and 404s on an unknown user', async () => {
    const bad = await supertest(app)
      .get('/api/v1/admin/users/not-a-uuid')
      .set('Authorization', AUTH_HEADER);
    expect(bad.status).toBe(400);

    vi.mocked(adminUserService.getAdminUser).mockRejectedValue(new NotFoundError('User not found'));
    const missing = await supertest(app)
      .get(`/api/v1/admin/users/${USER_ID}`)
      .set('Authorization', AUTH_HEADER);
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');
  });
});

describe('PUT /api/v1/admin/users/:id/role', () => {
  const put = (body: object, id = USER_ID) =>
    supertest(app)
      .put(`/api/v1/admin/users/${id}/role`)
      .set('Authorization', AUTH_HEADER)
      .send(body);

  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns { data } and takes the actor from the token, not the body', async () => {
    vi.mocked(adminUserService.updateUserRole).mockResolvedValue(DETAIL);

    const res = await put({ role: 'PROMOTER', reason: ' vouched ', adminId: 'someone-else' });

    expect(res.status).toBe(200);
    expect(res.body.data.role).toBe('PROMOTER');
    expect(adminUserService.updateUserRole).toHaveBeenCalledWith(ADMIN_ID, USER_ID, {
      role: 'PROMOTER',
      reason: 'vouched',
    });
  });

  it('400s for role ADMIN, and never reaches the service', async () => {
    const res = await put({ role: 'ADMIN' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(adminUserService.updateUserRole).not.toHaveBeenCalled();
  });

  it('400s on a missing or lowercase role, an over-long reason and a bad id', async () => {
    expect((await put({})).status).toBe(400);
    expect((await put({ role: 'promoter' })).status).toBe(400);
    expect((await put({ role: 'USER', reason: 'a'.repeat(501) })).status).toBe(400);
    expect((await put({ role: 'USER' }, 'nope')).status).toBe(400);
    expect(adminUserService.updateUserRole).not.toHaveBeenCalled();
  });

  it('maps service errors: 403 forbidden, 404 unknown user, 409 deadlock retry', async () => {
    vi.mocked(adminUserService.updateUserRole)
      .mockRejectedValueOnce(new ForbiddenError('You cannot change your own role'))
      .mockRejectedValueOnce(new NotFoundError('User not found'))
      .mockRejectedValueOnce(
        new ConflictError('Another admin changed this user at the same time; retry'),
      );

    const forbidden = await put({ role: 'USER' });
    expect(forbidden.status).toBe(403);
    expect(forbidden.body.error.code).toBe('FORBIDDEN');
    expect((await put({ role: 'USER' })).status).toBe(404);
    const conflict = await put({ role: 'USER' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('CONFLICT');
  });
});

describe('EH4: POST /api/v1/admin/users/:id/device-enrolment', () => {
  const LINK = {
    link: 'https://app.example/sign-in-code#code=ABCDEFGHJK',
    accountEmail: 'alex@example.com',
    expiresAt: new Date('2026-12-09T21:00:00Z'),
  };
  const post = (id = USER_ID, body: object = {}) =>
    supertest(app)
      .post(`/api/v1/admin/users/${id}/device-enrolment`)
      .set('Authorization', AUTH_HEADER)
      .send(body);

  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns 201 with the link, the account email and the expiry', async () => {
    vi.mocked(adminUserService.createSignInLink).mockResolvedValue(LINK);

    const res = await post();

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      data: {
        link: LINK.link,
        accountEmail: LINK.accountEmail,
        expiresAt: LINK.expiresAt.toISOString(),
      },
    });
    // The code is in the fragment of the link, and nowhere else in the response.
    expect(new URL(res.body.data.link).search).toBe('');
  });

  it('takes the actor from the token, never from the body', async () => {
    vi.mocked(adminUserService.createSignInLink).mockResolvedValue(LINK);

    await post(USER_ID, { adminId: 'someone-else', actorId: 'someone-else' });

    expect(adminUserService.createSignInLink).toHaveBeenCalledWith(ADMIN_ID, USER_ID);
  });

  it('400s on a bad id, and never reaches the service', async () => {
    expect((await post('nope')).status).toBe(400);
    expect(adminUserService.createSignInLink).not.toHaveBeenCalled();
  });

  it('maps service errors: 403 for an ADMIN target (self included), 404, 409, 429, 501 and 503', async () => {
    vi.mocked(adminUserService.createSignInLink)
      .mockRejectedValueOnce(
        new ForbiddenError('Sign-in links are not available for admin accounts'),
      )
      .mockRejectedValueOnce(new NotFoundError('User not found'))
      .mockRejectedValueOnce(new ConflictError('google only'))
      .mockRejectedValueOnce(new RateLimitedError('budget spent'))
      .mockRejectedValueOnce(new NotImplementedError('Sign-in links need FRONTEND_URL'))
      .mockRejectedValueOnce(new ServiceUnavailableError());

    const statuses = [];
    for (const id of [ADMIN_ID, USER_ID, USER_ID, USER_ID, USER_ID, USER_ID]) {
      statuses.push((await post(id)).status);
    }
    expect(statuses).toEqual([403, 404, 409, 429, 501, 503]);
  });
});
