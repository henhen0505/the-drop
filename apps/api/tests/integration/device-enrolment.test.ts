import { beforeEach, describe, expect, it, vi } from 'vitest';
import supertest from 'supertest';

// The limiters are stubbed out here; rate-limit.test.ts covers them (EH3).
vi.mock('../../src/middleware/rate-limit', () => import('../helpers/no-rate-limit'));

vi.mock('../../src/modules/auth/auth.service', () => ({
  registerUser: vi.fn(),
  loginUser: vi.fn(),
  rotateRefreshToken: vi.fn(),
  logoutSession: vi.fn(),
  revokeAllUserTokens: vi.fn(),
  loginOrRegisterWithGoogle: vi.fn(),
  requestPasswordReset: vi.fn(),
  resetPassword: vi.fn(),
  signAccessToken: vi.fn().mockReturnValue('mock-access-token'),
  verifyAccessToken: vi
    .fn()
    .mockReturnValue({ sub: 'user-1', email: 'test@test.com', role: 'USER' }),
}));

vi.mock('../../src/modules/auth/device-enrolment.service', () => ({
  createEnrolment: vi.fn(),
  redeemEnrolment: vi.fn(),
}));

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

import { createApp } from '../../src/app';
import { config } from '../../src/config/index';
import * as enrolment from '../../src/modules/auth/device-enrolment.service';
import {
  ConflictError,
  RateLimitedError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from '../../src/utils/errors';

const app = createApp();
const CREATE = '/api/v1/auth/sign-in-codes';
const REDEEM = '/api/v1/auth/device-enrolment';
const EXPIRES = new Date('2026-12-08T22:00:00.000Z');
const DT_NAME = 'dt_0123456789abcdef';
const OK_MESSAGE = 'Code accepted. Sign in with your password.';

describe('EH1: POST /api/v1/auth/sign-in-codes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(enrolment.createEnrolment).mockResolvedValue({
      code: 'ABCDEFGHJK',
      expiresAt: EXPIRES,
      accountEmail: 'test@test.com',
    });
  });

  const create = () =>
    supertest(app)
      .post(CREATE)
      .set('Authorization', 'Bearer valid-token')
      .set('Cookie', 'refreshToken=rt-cookie');

  it('401 without a bearer token, and the service is not called', async () => {
    const res = await supertest(app).post(CREATE).set('Cookie', 'refreshToken=rt-cookie');

    expect(res.status).toBe(401);
    expect(enrolment.createEnrolment).not.toHaveBeenCalled();
  });

  it('passes the token subject and the refresh cookie to the service', async () => {
    await create();

    expect(enrolment.createEnrolment).toHaveBeenCalledWith({
      issuedBy: 'self',
      userId: 'user-1',
      rawRefreshToken: 'rt-cookie',
    });
  });

  it('passes no cookie when there is none or it is empty', async () => {
    await supertest(app).post(CREATE).set('Authorization', 'Bearer valid-token');
    await supertest(app)
      .post(CREATE)
      .set('Authorization', 'Bearer valid-token')
      .set('Cookie', 'refreshToken=');

    expect(vi.mocked(enrolment.createEnrolment).mock.calls).toEqual([
      [{ issuedBy: 'self', userId: 'user-1', rawRefreshToken: undefined }],
      [{ issuedBy: 'self', userId: 'user-1', rawRefreshToken: undefined }],
    ]);
  });

  it('201 with the code in its display form and the expiry, and nothing else', async () => {
    const res = await create();

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ data: { code: 'ABCDE-FGHJK', expiresAt: EXPIRES.toISOString() } });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('rejects a cross-site request before the service', async () => {
    const res = await create().set('Sec-Fetch-Site', 'cross-site');

    expect(res.status).toBe(403);
    expect(res.body.error.message).toBe('Cross-site request blocked');
    expect(enrolment.createEnrolment).not.toHaveBeenCalled();
  });

  it('maps the service errors: 401, 409, 429 and 503', async () => {
    vi.mocked(enrolment.createEnrolment)
      .mockRejectedValueOnce(new UnauthorizedError('Session ended'))
      .mockRejectedValueOnce(new ConflictError('google only'))
      .mockRejectedValueOnce(new RateLimitedError('budget spent'))
      .mockRejectedValueOnce(new ServiceUnavailableError());

    expect((await create()).status).toBe(401);
    expect((await create()).status).toBe(409);
    expect((await create()).status).toBe(429);
    expect((await create()).status).toBe(503);
  });
});

describe('EH2: POST /api/v1/auth/device-enrolment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(enrolment.redeemEnrolment).mockResolvedValue({
      device: { set: { name: DT_NAME, value: 'v1.aaaaaaaa.nonce.1.mac' }, expire: [] },
    });
  });

  const redeem = (body: object = { email: 'victim@x.com', code: 'ABCDE-FGHJK' }) =>
    supertest(app).post(REDEEM).send(body);

  it('" Victim@X.COM " reaches the service as victim@x.com, with the code as typed and only dt_* cookies', async () => {
    await redeem({ email: ' Victim@X.COM ', code: ' abcde-fghjk ' }).set(
      'Cookie',
      `refreshToken=rt-0; ${DT_NAME}=value-1; session=abc`,
    );

    expect(enrolment.redeemEnrolment).toHaveBeenCalledWith('victim@x.com', ' abcde-fghjk ', {
      [DT_NAME]: 'value-1',
    });
  });

  it('a 33-character code is a 400 VALIDATION_ERROR, and the service is not called', async () => {
    const res = await redeem({ email: 'victim@x.com', code: 'A'.repeat(33) });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(enrolment.redeemEnrolment).not.toHaveBeenCalled();
  });

  it('a missing or empty code and a bad email are 400s too', async () => {
    expect((await redeem({ email: 'victim@x.com' })).status).toBe(400);
    expect((await redeem({ email: 'victim@x.com', code: '' })).status).toBe(400);
    expect((await redeem({ email: 'nope', code: 'ABCDE-FGHJK' })).status).toBe(400);
    expect(enrolment.redeemEnrolment).not.toHaveBeenCalled();
  });

  it('200 with the exact message, and the dt_* cookie with the device cookie attributes', async () => {
    const res = await redeem();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { message: OK_MESSAGE } });
    const cookie = ([] as string[])
      .concat(res.headers['set-cookie'] ?? [])
      .find((c) => c.startsWith(`${DT_NAME}=`));
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/api/v1/auth');
    expect(cookie).toContain('Max-Age=7776000');
  });

  it('every service failure gives the same 400 envelope, byte for byte', async () => {
    const miss = new ValidationError('Invalid or expired code');
    const bodies: string[] = [];
    for (const failure of [miss, new ValidationError('Invalid or expired code'), miss]) {
      vi.mocked(enrolment.redeemEnrolment).mockRejectedValueOnce(failure);
      const res = await redeem();
      expect(res.status).toBe(400);
      bodies.push(res.text);
    }
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!)).toEqual({
      error: { code: 'VALIDATION_ERROR', message: 'Invalid or expired code' },
    });
  });

  it('N3: a cross-site request is a 403 and never reaches the service', async () => {
    const mutable = config as { frontendUrl: string | undefined };
    const saved = mutable.frontendUrl;
    mutable.frontendUrl = 'https://app.example.com';
    try {
      const site = await redeem().set('Sec-Fetch-Site', 'cross-site');
      const origin = await redeem().set('Origin', 'https://evil.example');

      expect(site.status).toBe(403);
      expect(origin.status).toBe(403);
      expect(site.body.error.message).toBe('Cross-site request blocked');
      expect(enrolment.redeemEnrolment).not.toHaveBeenCalled();
    } finally {
      mutable.frontendUrl = saved;
    }
  });

  it('a 503 from the store is a 503', async () => {
    vi.mocked(enrolment.redeemEnrolment).mockRejectedValueOnce(new ServiceUnavailableError());
    expect((await redeem()).status).toBe(503);
  });
});
