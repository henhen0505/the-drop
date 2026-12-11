import { beforeEach, describe, expect, it, vi } from 'vitest';
import supertest from 'supertest';

// Keep a local apps/api/.env from supplying FRONTEND_URL; these tests need it unset.
vi.mock('dotenv/config', () => ({}));
vi.hoisted(() => {
  delete process.env.FRONTEND_URL;
});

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

vi.mock('../../src/build-info', () => ({ readBuildVersion: vi.fn(() => null) }));

import { createApp } from '../../src/app';
import { readBuildVersion } from '../../src/build-info';

const SHA = '0123456789abcdef0123456789abcdef01234567';

describe('GET /api/v1/health', () => {
  beforeEach(() => {
    vi.mocked(readBuildVersion).mockClear();
  });

  it('returns 200 with status ok and a null version when there is no build info', async () => {
    vi.mocked(readBuildVersion).mockReturnValueOnce(null);
    const app = createApp();
    const response = await supertest(app).get('/api/v1/health');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok', version: null });
  });

  it('reports the deployed SHA as version', async () => {
    vi.mocked(readBuildVersion).mockReturnValueOnce(SHA);
    const app = createApp();
    const response = await supertest(app).get('/api/v1/health');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: 'ok', version: SHA });
  });

  it('reads the build info once at boot, not per request', async () => {
    vi.mocked(readBuildVersion).mockReturnValueOnce(SHA);
    const app = createApp();
    await supertest(app).get('/api/v1/health');
    const second = await supertest(app).get('/api/v1/health');

    expect(second.body).toEqual({ status: 'ok', version: SHA });
    expect(readBuildVersion).toHaveBeenCalledTimes(1);
  });
});

describe('unmatched routes', () => {
  it('returns the standard 404 error envelope instead of the Express default', async () => {
    const app = createApp();
    const response = await supertest(app).get('/api/v1/bogus-route-that-does-not-exist');

    expect(response.status).toBe(404);
    expect(response.body).toEqual({
      error: { code: 'NOT_FOUND', message: 'Route not found' },
    });
  });
});

describe('CORS without FRONTEND_URL', () => {
  it('sends no Access-Control-Allow-Origin header to a foreign origin', async () => {
    const app = createApp();
    const response = await supertest(app)
      .get('/api/v1/health')
      .set('Origin', 'https://evil.example');

    expect(response.status).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});
