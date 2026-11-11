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

vi.mock('../../src/modules/users/current-role', () => ({ getCurrentRole: vi.fn() }));

vi.mock('../../src/modules/promoters/promoter-application.service', () => ({
  getPromoterStatus: vi.fn(),
  createPromoterApplication: vi.fn(),
  toPromoterApplicationView: vi.fn(),
}));

vi.mock('../../src/modules/admin/promoter-application-review.service', () => ({
  listPromoterApplications: vi.fn(),
  reviewPromoterApplication: vi.fn(),
}));

import { createApp } from '../../src/app';
import * as currentRole from '../../src/modules/users/current-role';
import * as authService from '../../src/modules/auth/auth.service';
import * as applicationService from '../../src/modules/promoters/promoter-application.service';
import * as reviewService from '../../src/modules/admin/promoter-application-review.service';
import { ConflictError, NotFoundError } from '../../src/utils/errors';

const app = createApp();
const AUTH_HEADER = 'Bearer valid-token';
const CALLER_ID = '99999999-9999-4999-8999-999999999999';
const APP_ID = '11111111-1111-4111-8111-111111111111';

type Role = 'USER' | 'PROMOTER' | 'ADMIN';

function actingAs(role: Role, dbRole: Role = role): void {
  vi.mocked(currentRole.getCurrentRole).mockResolvedValue(dbRole);
  vi.mocked(authService.verifyAccessToken).mockReturnValue({
    sub: CALLER_ID,
    email: 'a@test.com',
    role,
  });
}

const VALID_BODY = { organizationName: 'Warehouse Nights', websiteUrl: 'https://w.example' };

const VIEW = {
  id: APP_ID,
  organizationName: 'Warehouse Nights',
  websiteUrl: 'https://w.example',
  socialUrl: null,
  message: null,
  status: 'PENDING' as const,
  reviewNotes: null,
  reviewedAt: null,
  createdAt: new Date('2026-11-01T00:00:00Z'),
};

const ADMIN_VIEW = {
  ...VIEW,
  applicant: {
    id: '22222222-2222-4222-8222-222222222222',
    email: 'alex@example.com',
    displayName: 'Alex',
    role: 'USER' as const,
    createdAt: new Date('2026-09-01T00:00:00Z'),
    submissions: { approved: 0, rejected: 0 },
  },
  reviewedBy: null,
};

function expectNoServiceCall(): void {
  expect(applicationService.getPromoterStatus).not.toHaveBeenCalled();
  expect(applicationService.createPromoterApplication).not.toHaveBeenCalled();
  expect(reviewService.listPromoterApplications).not.toHaveBeenCalled();
  expect(reviewService.reviewPromoterApplication).not.toHaveBeenCalled();
}

describe('GET /api/v1/users/me/promoter', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('401s without a token', async () => {
    const res = await supertest(app).get('/api/v1/users/me/promoter');
    expect(res.status).toBe(401);
    expectNoServiceCall();
  });

  it.each(['USER', 'PROMOTER', 'ADMIN'] as const)(
    'returns the status as { data } for a %s token, keyed on the token subject',
    async (role) => {
      actingAs(role);
      const status = {
        role,
        application: role === 'USER' ? VIEW : null,
        vetting: null,
        canApply: false,
        reapplyAfter: null,
      };
      vi.mocked(applicationService.getPromoterStatus).mockResolvedValue(status);

      const res = await supertest(app)
        .get('/api/v1/users/me/promoter')
        .set('Authorization', AUTH_HEADER);

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ role, canApply: false, reapplyAfter: null });
      expect(applicationService.getPromoterStatus).toHaveBeenCalledWith(CALLER_ID);
    },
  );
});

describe('POST /api/v1/users/me/promoter-application', () => {
  const post = (body: object) =>
    supertest(app)
      .post('/api/v1/users/me/promoter-application')
      .set('Authorization', AUTH_HEADER)
      .send(body);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('401s without a token', async () => {
    const res = await supertest(app).post('/api/v1/users/me/promoter-application').send(VALID_BODY);
    expect(res.status).toBe(401);
    expectNoServiceCall();
  });

  it('403s for PROMOTER and ADMIN tokens, before the service', async () => {
    for (const role of ['PROMOTER', 'ADMIN'] as const) {
      actingAs(role);
      expect((await post(VALID_BODY)).status).toBe(403);
    }
    expectNoServiceCall();
  });

  it('201s with { data } and takes the applicant from the token, not the body', async () => {
    actingAs('USER');
    vi.mocked(applicationService.createPromoterApplication).mockResolvedValue(VIEW);

    const res = await post({
      ...VALID_BODY,
      message: ' hi ',
      userId: 'someone-else',
      status: 'APPROVED',
    });

    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ id: APP_ID, status: 'PENDING' });
    expect(applicationService.createPromoterApplication).toHaveBeenCalledWith(CALLER_ID, {
      organizationName: 'Warehouse Nights',
      websiteUrl: 'https://w.example',
      message: 'hi',
    });
  });

  it('400s on a missing link, a javascript: link, a bad name, and never reaches the service', async () => {
    actingAs('USER');
    for (const body of [
      { organizationName: 'X' },
      { organizationName: 'X', websiteUrl: 'javascript:alert(1)' },
      { organizationName: 'X', socialUrl: 'data:text/html,x' },
      { organizationName: '', websiteUrl: 'https://w.example' },
      { websiteUrl: 'https://w.example' },
    ]) {
      const res = await post(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(applicationService.createPromoterApplication).not.toHaveBeenCalled();
  });

  it('409s with details when the service reports a pending application', async () => {
    actingAs('USER');
    vi.mocked(applicationService.createPromoterApplication).mockRejectedValue(
      new ConflictError('You already have a pending application', { applicationId: APP_ID }),
    );

    const res = await post(VALID_BODY);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    expect(res.body.error.details).toEqual({ applicationId: APP_ID });
  });
});

describe('guards on every /admin/promoter-applications route', () => {
  const ROUTES = [
    { method: 'get', path: '/api/v1/admin/promoter-applications' },
    { method: 'patch', path: `/api/v1/admin/promoter-applications/${APP_ID}` },
  ] as const;

  const call = (method: 'get' | 'patch', path: string) => {
    const req = supertest(app)[method](path).set('Authorization', AUTH_HEADER);
    return method === 'patch' ? req.send({ status: 'APPROVED' }) : req;
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(ROUTES)('$method $path: 401 without a token', async ({ method, path }) => {
    const res = await supertest(app)[method](path).send({ status: 'APPROVED' });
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
    '$method $path: 403 for an ADMIN token whose DB role is no longer ADMIN (requireCurrentRole)',
    async ({ method, path }) => {
      actingAs('ADMIN', 'USER');
      expect((await call(method, path)).status).toBe(403);
      expect(currentRole.getCurrentRole).toHaveBeenCalledWith(CALLER_ID);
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

describe('GET /api/v1/admin/promoter-applications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns { data, cursor } and defaults the status to PENDING', async () => {
    vi.mocked(reviewService.listPromoterApplications).mockResolvedValue({
      data: [ADMIN_VIEW],
      cursor: 'next',
    });

    const res = await supertest(app)
      .get('/api/v1/admin/promoter-applications?limit=5&cursor=abc')
      .set('Authorization', AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body.cursor).toBe('next');
    expect(res.body.data[0]).toMatchObject({
      id: APP_ID,
      applicant: { email: 'alex@example.com' },
    });
    expect(reviewService.listPromoterApplications).toHaveBeenCalledWith({
      status: 'PENDING',
      limit: 5,
      cursor: 'abc',
    });
  });

  it('400s on an unknown status or a bad limit', async () => {
    for (const query of ['status=MERGED', 'limit=0', 'limit=101']) {
      const res = await supertest(app)
        .get(`/api/v1/admin/promoter-applications?${query}`)
        .set('Authorization', AUTH_HEADER);
      expect(res.status).toBe(400);
    }
    expect(reviewService.listPromoterApplications).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/v1/admin/promoter-applications/:id', () => {
  const patch = (body: object, id = APP_ID) =>
    supertest(app)
      .patch(`/api/v1/admin/promoter-applications/${id}`)
      .set('Authorization', AUTH_HEADER)
      .send(body);

  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns { data } and takes the reviewer from the token, not the body', async () => {
    vi.mocked(reviewService.reviewPromoterApplication).mockResolvedValue({
      ...ADMIN_VIEW,
      status: 'APPROVED',
    });

    const res = await patch({ status: 'APPROVED', reviewNotes: ' welcome ', reviewedBy: 'x' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('APPROVED');
    expect(reviewService.reviewPromoterApplication).toHaveBeenCalledWith(APP_ID, CALLER_ID, {
      status: 'APPROVED',
      reviewNotes: 'welcome',
    });
  });

  it('400s on PENDING, a missing status, an over-long note and a bad id', async () => {
    for (const [body, id] of [
      [{ status: 'PENDING' }, APP_ID],
      [{}, APP_ID],
      [{ status: 'REJECTED', reviewNotes: 'a'.repeat(2001) }, APP_ID],
      [{ status: 'APPROVED' }, 'not-a-uuid'],
    ] as const) {
      expect((await patch(body, id)).status).toBe(400);
    }
    expect(reviewService.reviewPromoterApplication).not.toHaveBeenCalled();
  });

  it('maps service errors to 404 and 409', async () => {
    vi.mocked(reviewService.reviewPromoterApplication).mockRejectedValueOnce(
      new NotFoundError('Promoter application not found'),
    );
    expect((await patch({ status: 'REJECTED' })).status).toBe(404);

    vi.mocked(reviewService.reviewPromoterApplication).mockRejectedValueOnce(
      new ConflictError('Application has already been reviewed'),
    );
    const conflict = await patch({ status: 'REJECTED' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('CONFLICT');
  });
});
