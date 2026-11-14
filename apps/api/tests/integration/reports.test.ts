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

vi.mock('../../src/modules/reports/report.service', () => ({
  createReport: vi.fn(),
  listMyReports: vi.fn(),
}));

import { createApp } from '../../src/app';
import * as authService from '../../src/modules/auth/auth.service';
import * as reportService from '../../src/modules/reports/report.service';
import { ConflictError, NotFoundError, RateLimitedError } from '../../src/utils/errors';

const app = createApp();
const AUTH_HEADER = 'Bearer valid-token';
const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const DUP_ID = '22222222-2222-4222-8222-222222222222';
const REPORT_ID = '44444444-4444-4444-8444-444444444444';

const VIEW = {
  id: REPORT_ID,
  eventId: EVENT_ID,
  event: { id: EVENT_ID, title: 'Knock2 at Brooklyn Mirage', slug: 'knock2-mirage' },
  reason: 'WRONG_DATE_TIME' as const,
  details: 'Doors are at 9',
  duplicateOfEventId: null,
  status: 'OPEN' as const,
  resolution: null,
  createdAt: new Date('2026-11-12T12:00:00Z'),
  reviewedAt: null,
};

function actingAs(role: 'USER' | 'PROMOTER' | 'ADMIN'): void {
  vi.mocked(authService.verifyAccessToken).mockReturnValue({
    sub: 'user-1',
    email: 'u@test.com',
    role,
  });
}

const post = (payload: unknown, id = EVENT_ID) =>
  supertest(app)
    .post(`/api/v1/events/${id}/reports`)
    .set('Authorization', AUTH_HEADER)
    .send(payload as object);

describe('POST /api/v1/events/:id/reports', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('USER');
    vi.mocked(reportService.createReport).mockResolvedValue(VIEW);
  });

  it('creates a report: 201 with the report in a data envelope, serialized dates', async () => {
    const res = await post({ reason: 'WRONG_DATE_TIME', details: '  Doors are at 9  ' });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      data: { ...VIEW, createdAt: '2026-11-12T12:00:00.000Z' },
    });
  });

  it('passes the token subject, the path id and the validated, trimmed body to the service', async () => {
    await post({ reason: 'WRONG_DATE_TIME', details: '  Doors are at 9  ' });

    expect(reportService.createReport).toHaveBeenCalledWith('user-1', EVENT_ID, {
      reason: 'WRONG_DATE_TIME',
      details: 'Doors are at 9',
    });
  });

  it('lets a promoter report', async () => {
    actingAs('PROMOTER');
    expect((await post({ reason: 'SPAM' })).status).toBe(201);
  });

  it('403s an admin and 401s an anonymous caller, never reaching the service', async () => {
    actingAs('ADMIN');
    expect((await post({ reason: 'SPAM' })).status).toBe(403);

    const anonymous = await supertest(app)
      .post(`/api/v1/events/${EVENT_ID}/reports`)
      .send({ reason: 'SPAM' });
    expect(anonymous.status).toBe(401);
    expect(reportService.createReport).not.toHaveBeenCalled();
  });

  it('400s on an invalid body or path id without reaching the service', async () => {
    const responses = await Promise.all([
      post({}),
      post({ reason: 'BORING' }),
      post({ reason: 'OTHER' }),
      post({ reason: 'OTHER', details: 'too short' }),
      post({ reason: 'SPAM', details: 'x'.repeat(1001) }),
      post({ reason: 'SPAM', duplicateOfEventId: DUP_ID }),
      post({ reason: 'DUPLICATE', duplicateOfEventId: 'not-a-uuid' }),
      post({ reason: 'SPAM' }, 'not-a-uuid'),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(reportService.createReport).not.toHaveBeenCalled();
  });

  it('maps 404, 409 (with the existing report id) and 429 from the service', async () => {
    vi.mocked(reportService.createReport).mockRejectedValueOnce(
      new NotFoundError('Event not found'),
    );
    const missing = await post({ reason: 'SPAM' });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('NOT_FOUND');

    vi.mocked(reportService.createReport).mockRejectedValueOnce(
      new ConflictError('You already have an open report on this listing', { reportId: REPORT_ID }),
    );
    const duplicate = await post({ reason: 'SPAM' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.details).toEqual({ reportId: REPORT_ID });

    vi.mocked(reportService.createReport).mockRejectedValueOnce(new RateLimitedError('slow down'));
    const limited = await post({ reason: 'SPAM' });
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
  });
});

describe('GET /api/v1/users/me/reports', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('USER');
    vi.mocked(reportService.listMyReports).mockResolvedValue({ data: [VIEW], cursor: null });
  });

  const get = (query = '') =>
    supertest(app).get(`/api/v1/users/me/reports${query}`).set('Authorization', AUTH_HEADER);

  it('returns the list envelope with a cursor field', async () => {
    const res = await get();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [{ ...VIEW, createdAt: '2026-11-12T12:00:00.000Z' }],
      cursor: null,
    });
    expect(reportService.listMyReports).toHaveBeenCalledWith('user-1', {
      eventId: undefined,
      status: undefined,
      limit: undefined,
      cursor: undefined,
    });
  });

  it('passes the filters through, coercing limit', async () => {
    await get(`?eventId=${EVENT_ID}&status=OPEN&limit=5&cursor=abc`);

    expect(reportService.listMyReports).toHaveBeenCalledWith('user-1', {
      eventId: EVENT_ID,
      status: 'OPEN',
      limit: 5,
      cursor: 'abc',
    });
  });

  it('is open to every authenticated role, and 401s without a token', async () => {
    actingAs('ADMIN');
    expect((await get()).status).toBe(200);

    const anonymous = await supertest(app).get('/api/v1/users/me/reports');
    expect(anonymous.status).toBe(401);
  });

  it('400s on a bad filter without reaching the service', async () => {
    for (const query of ['?status=DONE', '?eventId=x', '?limit=0', '?limit=101']) {
      expect((await get(query)).status, query).toBe(400);
    }
    expect(reportService.listMyReports).not.toHaveBeenCalled();
  });
});
