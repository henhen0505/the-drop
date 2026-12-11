import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import supertest from 'supertest';

// The real limiters count per IP in memory for each app, and every supertest
// request here comes from the same loopback address, so the anonymous and
// credential limits would trip well before the file finishes. Limits are
// tested in rate-limit.test.ts; stub them out here.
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
import * as authService from '../../src/modules/auth/auth.service';
import * as enrolment from '../../src/modules/auth/device-enrolment.service';
import { NO_DEVICE_CHANGE } from '../../src/modules/auth/device-cookie';
import { settleDetached } from '../../src/utils/detached';
import { logger } from '../../src/utils/logger';
import {
  ConflictError,
  LoginThrottledError,
  NotImplementedError,
  RateLimitedError,
  ServiceUnavailableError,
  UnauthorizedError,
} from '../../src/utils/errors';

const app = createApp();

// forgot-password hands its work to runDetached after the response; let it finish before the next
// test clears the mocks (the same-origin blocks below POST forgot-password too).
afterEach(() => settleDetached());

describe('POST /api/v1/auth/register', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 201 with user data and sets refresh cookie', async () => {
    vi.mocked(authService.registerUser).mockResolvedValue({
      user: {
        id: 'u1',
        email: 'test@test.com',
        displayName: 'Test',
        role: 'USER',
        avatarUrl: null,
      },
      accessToken: 'at-123',
      refreshToken: 'rt-123',
      device: NO_DEVICE_CHANGE,
    });

    const res = await supertest(app)
      .post('/api/v1/auth/register')
      .send({ email: 'test@test.com', password: 'password123', displayName: 'Test' });

    expect(res.status).toBe(201);
    expect(res.body.data.user.email).toBe('test@test.com');
    expect(res.body.data.accessToken).toBe('at-123');

    const cookie = Array.isArray(res.headers['set-cookie'])
      ? res.headers['set-cookie'].join('; ')
      : res.headers['set-cookie'];
    expect(cookie).toBeDefined();
    expect(cookie).toContain('refreshToken=');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Path=/api/v1/auth');
  });

  it('returns 400 for invalid email', async () => {
    const res = await supertest(app)
      .post('/api/v1/auth/register')
      .send({ email: 'bad', password: 'password123', displayName: 'Test' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('returns 400 for short password', async () => {
    const res = await supertest(app)
      .post('/api/v1/auth/register')
      .send({ email: 'test@test.com', password: 'short', displayName: 'Test' });
    expect(res.status).toBe(400);
  });

  it('returns 409 when the service reports a duplicate account', async () => {
    const { ConflictError } = await import('../../src/utils/errors');
    vi.mocked(authService.registerUser).mockRejectedValue(
      new ConflictError('An account with this email already exists'),
    );

    const res = await supertest(app)
      .post('/api/v1/auth/register')
      .send({ email: 'test@test.com', password: 'password123', displayName: 'Test' });

    expect(res.status).toBe(409);
  });
});

describe('POST /api/v1/auth/login', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 200 with auth data on success', async () => {
    vi.mocked(authService.loginUser).mockResolvedValue({
      user: {
        id: 'u1',
        email: 'test@test.com',
        displayName: 'Test',
        role: 'USER',
        avatarUrl: null,
      },
      accessToken: 'at-456',
      refreshToken: 'rt-456',
      device: NO_DEVICE_CHANGE,
    });

    const res = await supertest(app)
      .post('/api/v1/auth/login')
      .send({ email: 'test@test.com', password: 'password123' });

    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBe('at-456');
  });

  it('returns 401 for wrong credentials (service throws UnauthorizedError)', async () => {
    vi.mocked(authService.loginUser).mockRejectedValue(
      new UnauthorizedError('Invalid email or password'),
    );

    const res = await supertest(app)
      .post('/api/v1/auth/login')
      .send({ email: 'test@test.com', password: 'wrongpass' });

    expect(res.status).toBe(401);
  });

  it('returns 400 for an invalid email', async () => {
    const res = await supertest(app)
      .post('/api/v1/auth/login')
      .send({ email: 'bad', password: 'password123' });

    expect(res.status).toBe(400);
  });
});

describe('POST /api/v1/auth/refresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 200 with new tokens when cookie and CSRF header are present', async () => {
    vi.mocked(authService.rotateRefreshToken).mockResolvedValue({
      user: {
        id: 'u1',
        email: 'test@test.com',
        displayName: 'Test',
        role: 'USER',
        avatarUrl: null,
      },
      accessToken: 'at-new',
      refreshToken: 'rt-new',
      device: NO_DEVICE_CHANGE,
    });

    const res = await supertest(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', 'refreshToken=old-token')
      .set('X-CSRF-Token', 'some-csrf');

    expect(res.status).toBe(200);
    expect(res.body.data.accessToken).toBe('at-new');
  });

  it('returns 401 when CSRF header is missing', async () => {
    const res = await supertest(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', 'refreshToken=old-token');

    expect(res.status).toBe(401);
  });

  it('returns 401 when refresh cookie is missing', async () => {
    const res = await supertest(app).post('/api/v1/auth/refresh').set('X-CSRF-Token', 'some-csrf');

    expect(res.status).toBe(401);
  });

  it('returns 401 when the service rejects the token as invalid', async () => {
    vi.mocked(authService.rotateRefreshToken).mockRejectedValue(
      new UnauthorizedError('Invalid refresh token'),
    );

    const res = await supertest(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', 'refreshToken=old-token')
      .set('X-CSRF-Token', 'some-csrf');

    expect(res.status).toBe(401);
  });
});

describe('POST /api/v1/auth/logout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function logout() {
    return supertest(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', 'Bearer mock-access-token')
      .set('Cookie', 'refreshToken=some-token')
      .set('X-CSRF-Token', 'csrf-val');
  }

  it.each(['revoked', 'reuse', 'unknown'] as const)(
    'returns 204 and clears the cookie when the service says %s',
    async (outcome) => {
      vi.mocked(authService.logoutSession).mockResolvedValue(outcome);

      const res = await logout();

      expect(res.status).toBe(204);
      const cookie = String(res.headers['set-cookie']);
      expect(cookie).toContain('refreshToken=;');
      expect(cookie).toContain('Max-Age=0');
    },
  );

  it('returns 204 and sets no cookie for a token that belongs to another user', async () => {
    vi.mocked(authService.logoutSession).mockResolvedValue('foreign');

    const res = await logout();

    expect(res.status).toBe(204);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('passes the raw cookie and the authenticated user id to the service', async () => {
    vi.mocked(authService.logoutSession).mockResolvedValue('revoked');

    await logout();

    expect(authService.logoutSession).toHaveBeenCalledWith('some-token', 'user-1');
  });

  it('returns 401 without auth header', async () => {
    const res = await supertest(app)
      .post('/api/v1/auth/logout')
      .set('Cookie', 'refreshToken=some-token')
      .set('X-CSRF-Token', 'csrf-val');

    expect(res.status).toBe(401);
    expect(authService.logoutSession).not.toHaveBeenCalled();
  });

  it('returns 401 without CSRF header', async () => {
    const res = await supertest(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', 'Bearer mock-access-token')
      .set('Cookie', 'refreshToken=some-token');

    expect(res.status).toBe(401);
    expect(authService.logoutSession).not.toHaveBeenCalled();
  });

  it('returns 401 Missing refresh token without the refresh cookie', async () => {
    const res = await supertest(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', 'Bearer mock-access-token')
      .set('X-CSRF-Token', 'csrf-val');

    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe('Missing refresh token');
    expect(authService.logoutSession).not.toHaveBeenCalled();
  });
});

describe('POST /api/v1/auth/google', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 200 with auth data and isNewUser flag', async () => {
    vi.mocked(authService.loginOrRegisterWithGoogle).mockResolvedValue({
      user: {
        id: 'u1',
        email: 'test@test.com',
        displayName: 'Test',
        role: 'USER',
        avatarUrl: null,
      },
      accessToken: 'at-g',
      refreshToken: 'rt-g',
      isNewUser: true,
    });

    const res = await supertest(app)
      .post('/api/v1/auth/google')
      .send({ idToken: 'some-google-id-token' });

    expect(res.status).toBe(200);
    expect(res.body.data.isNewUser).toBe(true);
  });

  it('sets the refresh cookie with the same flags as login', async () => {
    vi.mocked(authService.loginOrRegisterWithGoogle).mockResolvedValue({
      user: {
        id: 'u1',
        email: 'test@test.com',
        displayName: 'Test',
        role: 'USER',
        avatarUrl: null,
      },
      accessToken: 'at-g',
      refreshToken: 'rt-g',
      isNewUser: false,
    });

    const res = await supertest(app)
      .post('/api/v1/auth/google')
      .send({ idToken: 'some-google-id-token' });

    const cookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []).join('; ');
    expect(cookie).toContain('refreshToken=rt-g');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).toContain('Path=/api/v1/auth');
  });

  it.each([
    [new UnauthorizedError('Google sign-in failed. Please try again.'), 401, 'UNAUTHORIZED'],
    [
      new ConflictError(
        'An account with this email already exists. Sign in with the method you used to create it.',
      ),
      409,
      'CONFLICT',
    ],
    [
      new NotImplementedError('Google sign-in is not configured on this server'),
      501,
      'NOT_IMPLEMENTED',
    ],
    [
      new ServiceUnavailableError('Google sign-in is temporarily unavailable.'),
      503,
      'SERVICE_UNAVAILABLE',
    ],
  ])('maps %s to the error envelope', async (error, status, code) => {
    vi.mocked(authService.loginOrRegisterWithGoogle).mockRejectedValue(error);

    const res = await supertest(app)
      .post('/api/v1/auth/google')
      .send({ idToken: 'some-google-id-token' });

    expect(res.status).toBe(status);
    expect(res.body.error).toMatchObject({ code, message: error.message });
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('returns 400 for an empty idToken', async () => {
    const res = await supertest(app).post('/api/v1/auth/google').send({ idToken: '' });
    expect(res.status).toBe(400);
  });
});

describe('POST /api/v1/auth/forgot-password', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('always returns 200 regardless of email existence', async () => {
    vi.mocked(authService.requestPasswordReset).mockResolvedValue(undefined);

    const res = await supertest(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'anyone@test.com' });

    expect(res.status).toBe(200);
    expect(res.body.data.message).toContain('reset link');
  });

  it('returns 400 for an invalid email, and never calls the service', async () => {
    const res = await supertest(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'not-an-email' });

    expect(res.status).toBe(400);
    await settleDetached();
    expect(authService.requestPasswordReset).not.toHaveBeenCalled();
  });

  it('answers before the account work finishes (N5), then runs it with the parsed email', async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(authService.requestPasswordReset).mockReturnValue(pending);

    try {
      const res = await supertest(app)
        .post('/api/v1/auth/forgot-password')
        .timeout({ response: 1000 })
        .send({ email: ' Ada@Example.COM ' });

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        data: { message: 'If the email exists, a reset link was sent.' },
      });
    } finally {
      finish();
    }
    await settleDetached();
    expect(authService.requestPasswordReset).toHaveBeenCalledTimes(1);
    expect(authService.requestPasswordReset).toHaveBeenCalledWith('ada@example.com');
  });

  it('returns the same 200 when the account work fails, and logs the failure (N5)', async () => {
    const boom = new Error('db down');
    vi.mocked(authService.requestPasswordReset).mockRejectedValue(boom);
    const logError = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

    try {
      const res = await supertest(app)
        .post('/api/v1/auth/forgot-password')
        .timeout({ response: 1000 })
        .send({ email: 'anyone@test.com' });
      await settleDetached();

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        data: { message: 'If the email exists, a reset link was sent.' },
      });
      expect(logError).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'detached_task',
          task: 'password_reset_request',
          outcome: 'failed',
        }),
        expect.any(String),
      );
    } finally {
      logError.mockRestore();
    }
  });
});

describe('POST /api/v1/auth/reset-password', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 200 on successful reset', async () => {
    vi.mocked(authService.resetPassword).mockResolvedValue({ device: NO_DEVICE_CHANGE });

    const res = await supertest(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: 'valid-token', newPassword: 'newpass123' });

    expect(res.status).toBe(200);
    // The web reset page treats a 2xx without this message as a failure.
    expect(res.body.data.message).toEqual(expect.any(String));
  });

  it('returns 400 for short password', async () => {
    const res = await supertest(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: 'valid-token', newPassword: 'short' });

    expect(res.status).toBe(400);
  });

  it('returns 400 when the service reports an invalid/expired token', async () => {
    const { ValidationError } = await import('../../src/utils/errors');
    vi.mocked(authService.resetPassword).mockRejectedValue(
      new ValidationError('Invalid or expired reset token'),
    );

    const res = await supertest(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: 'expired-token', newPassword: 'newpass123' });

    expect(res.status).toBe(400);
  });
});

describe('same-origin guard on the auth routes', () => {
  const FRONTEND = 'https://app.example.com';
  const mutableConfig = config as { frontendUrl: string | undefined };
  const originalFrontendUrl = mutableConfig.frontendUrl;

  // Each route would otherwise reach its handler: the body, cookie, header and bearer are all valid.
  const routes: Array<{ path: string; body?: object }> = [
    {
      path: '/api/v1/auth/register',
      body: { email: 'test@test.com', password: 'password123', displayName: 'Test' },
    },
    { path: '/api/v1/auth/login', body: { email: 'test@test.com', password: 'password123' } },
    { path: '/api/v1/auth/refresh' },
    { path: '/api/v1/auth/logout' },
    { path: '/api/v1/auth/google', body: { idToken: 'some-google-id-token' } },
    { path: '/api/v1/auth/forgot-password', body: { email: 'anyone@test.com' } },
    {
      path: '/api/v1/auth/reset-password',
      body: { token: 'some-reset-token', newPassword: 'password123' },
    },
  ];

  function post(path: string, body?: object) {
    return supertest(app)
      .post(path)
      .set('Authorization', 'Bearer mock-access-token')
      .set('Cookie', 'refreshToken=some-token')
      .set('X-CSRF-Token', '1')
      .send(body);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mutableConfig.frontendUrl = FRONTEND;
  });

  afterEach(() => {
    mutableConfig.frontendUrl = originalFrontendUrl;
  });

  it.each(routes)('$path returns 403 FORBIDDEN for Sec-Fetch-Site: cross-site', async (route) => {
    const res = await post(route.path, route.body).set('Sec-Fetch-Site', 'cross-site');

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(res.body.error.message).toBe('Cross-site request blocked');
    expect(authService.registerUser).not.toHaveBeenCalled();
    expect(authService.loginUser).not.toHaveBeenCalled();
    expect(authService.rotateRefreshToken).not.toHaveBeenCalled();
    expect(authService.logoutSession).not.toHaveBeenCalled();
    expect(authService.loginOrRegisterWithGoogle).not.toHaveBeenCalled();
  });

  it.each(routes)('$path returns 403 FORBIDDEN for a mismatched Origin', async (route) => {
    const res = await post(route.path, route.body).set('Origin', 'https://evil.example');

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it.each(routes)('$path is not blocked for a same-origin request', async (route) => {
    const res = await post(route.path, route.body)
      .set('Sec-Fetch-Site', 'same-origin')
      .set('Origin', FRONTEND);

    expect(res.status).not.toBe(403);
  });

  it('still accepts same-origin forgot-password and reset-password requests', async () => {
    vi.mocked(authService.requestPasswordReset).mockResolvedValue(undefined);
    vi.mocked(authService.resetPassword).mockResolvedValue({ device: NO_DEVICE_CHANGE });

    const forgot = await supertest(app)
      .post('/api/v1/auth/forgot-password')
      .set('Sec-Fetch-Site', 'same-origin')
      .send({ email: 'anyone@test.com' });
    const reset = await supertest(app)
      .post('/api/v1/auth/reset-password')
      .set('Sec-Fetch-Site', 'same-origin')
      .send({ token: 'some-reset-token', newPassword: 'password123' });

    expect(forgot.status).toBe(200);
    expect(reset.status).toBe(200);
  });
});

describe('refresh and logout session handling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refresh returns 200 when X-CSRF-Token is a fixed value like 1', async () => {
    vi.mocked(authService.rotateRefreshToken).mockResolvedValue({
      user: {
        id: 'u1',
        email: 'test@test.com',
        displayName: 'Test',
        role: 'USER',
        avatarUrl: null,
      },
      accessToken: 'at-new',
      refreshToken: 'rt-new',
      device: NO_DEVICE_CHANGE,
    });

    const res = await supertest(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', 'refreshToken=old-token')
      .set('X-CSRF-Token', '1');

    expect(res.status).toBe(200);
  });

  it('refresh passes the ROTATED_RECENTLY reason through in the error details', async () => {
    vi.mocked(authService.rotateRefreshToken).mockRejectedValue(
      new UnauthorizedError('Refresh token already rotated', { reason: 'ROTATED_RECENTLY' }),
    );

    const res = await supertest(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', 'refreshToken=old-token')
      .set('X-CSRF-Token', '1');

    expect(res.status).toBe(401);
    expect(res.body.error.details).toEqual({ reason: 'ROTATED_RECENTLY' });
  });

  it.each([
    ['Session ended', 'Session ended'],
    ['Invalid refresh token', 'Invalid refresh token'],
    ['Refresh token expired', 'Refresh token expired'],
  ])('refresh passes the 401 message "%s" through with no details', async (message) => {
    vi.mocked(authService.rotateRefreshToken).mockRejectedValue(new UnauthorizedError(message));

    const res = await supertest(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', 'refreshToken=old-token')
      .set('X-CSRF-Token', '1');

    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe(message);
    expect(res.body.error.details).toBeUndefined();
  });

  it('refresh returns 401 Missing refresh token without the cookie', async () => {
    const res = await supertest(app).post('/api/v1/auth/refresh').set('X-CSRF-Token', '1');

    expect(res.status).toBe(401);
    expect(res.body.error.message).toBe('Missing refresh token');
  });
});

describe('auth responses carry no csrfToken', () => {
  const authResult = {
    user: {
      id: 'u1',
      email: 'test@test.com',
      displayName: 'Test',
      role: 'USER' as const,
      avatarUrl: null,
    },
    accessToken: 'at',
    refreshToken: 'rt',
    device: NO_DEVICE_CHANGE,
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('register, login, refresh and google bodies have no csrfToken field', async () => {
    vi.mocked(authService.registerUser).mockResolvedValue(authResult);
    vi.mocked(authService.loginUser).mockResolvedValue(authResult);
    vi.mocked(authService.rotateRefreshToken).mockResolvedValue(authResult);
    vi.mocked(authService.loginOrRegisterWithGoogle).mockResolvedValue({
      ...authResult,
      isNewUser: false,
    });

    const responses = [
      await supertest(app)
        .post('/api/v1/auth/register')
        .send({ email: 'test@test.com', password: 'password123', displayName: 'Test' }),
      await supertest(app)
        .post('/api/v1/auth/login')
        .send({ email: 'test@test.com', password: 'password123' }),
      await supertest(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', 'refreshToken=old')
        .set('X-CSRF-Token', '1'),
      await supertest(app).post('/api/v1/auth/google').send({ idToken: 'some-google-id-token' }),
    ];

    for (const res of responses) {
      expect(res.status).toBeLessThan(300);
      expect(res.body.data.accessToken).toBe('at');
      expect(JSON.stringify(res.body)).not.toContain('csrfToken');
    }
  });
});

const USER = {
  id: 'u1',
  email: 'test@test.com',
  displayName: 'Test',
  role: 'USER',
  avatarUrl: null,
};
const DT_NAME = 'dt_0123456789abcdef';
const DT_OLD = 'dt_fedcba9876543210';
const DEVICE_CHANGE = {
  set: { name: DT_NAME, value: 'v1.aaaaaaaa.nonce.1.mac' },
  expire: [DT_OLD],
};
const setCookies = (res: { headers: Record<string, unknown> }): string[] =>
  ([] as string[]).concat((res.headers['set-cookie'] as string[] | undefined) ?? []);

type Agent = ReturnType<typeof supertest>;

/** One call per route that issues a device cookie, with its service mock resolved to `device`. */
const deviceRoutes = [
  {
    name: 'login',
    send: (agent: Agent, cookie?: string) =>
      withCookie(agent.post('/api/v1/auth/login'), cookie).send({
        email: 'test@test.com',
        password: 'password123',
      }),
    mock: (device: typeof DEVICE_CHANGE) =>
      vi.mocked(authService.loginUser).mockResolvedValue({
        user: USER,
        accessToken: 'at',
        refreshToken: 'rt-1',
        device,
      } as never),
  },
  {
    name: 'register',
    send: (agent: Agent, cookie?: string) =>
      withCookie(agent.post('/api/v1/auth/register'), cookie).send({
        email: 'test@test.com',
        password: 'password123',
        displayName: 'Test',
      }),
    mock: (device: typeof DEVICE_CHANGE) =>
      vi.mocked(authService.registerUser).mockResolvedValue({
        user: USER,
        accessToken: 'at',
        refreshToken: 'rt-1',
        device,
      } as never),
  },
  {
    name: 'refresh',
    send: (agent: Agent, cookie = 'refreshToken=rt-0') =>
      withCookie(agent.post('/api/v1/auth/refresh'), cookie).set('X-CSRF-Token', '1'),
    mock: (device: typeof DEVICE_CHANGE) =>
      vi.mocked(authService.rotateRefreshToken).mockResolvedValue({
        user: USER,
        accessToken: 'at',
        refreshToken: 'rt-1',
        device,
      } as never),
  },
  {
    name: 'reset-password',
    send: (agent: Agent, cookie?: string) =>
      withCookie(agent.post('/api/v1/auth/reset-password'), cookie).send({
        token: 't',
        newPassword: 'password123',
      }),
    mock: (device: typeof DEVICE_CHANGE) =>
      vi.mocked(authService.resetPassword).mockResolvedValue({ device } as never),
  },
  {
    name: 'device-enrolment',
    send: (agent: Agent, cookie?: string) =>
      withCookie(agent.post('/api/v1/auth/device-enrolment'), cookie).send({
        email: 'test@test.com',
        code: 'ABCDE-FGHJK',
      }),
    mock: (device: typeof DEVICE_CHANGE) =>
      vi.mocked(enrolment.redeemEnrolment).mockResolvedValue({ device } as never),
  },
];

function withCookie(req: supertest.Test, cookie?: string): supertest.Test {
  return cookie ? req.set('Cookie', cookie) : req;
}

describe('H1: the login throttle 429', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('carries Retry-After, RATE_LIMITED and the details, and no other throttle header', async () => {
    vi.mocked(authService.loginUser).mockRejectedValue(
      new LoginThrottledError('Too many sign-in attempts. Try again in 2 minutes.', 90),
    );

    const res = await supertest(app)
      .post('/api/v1/auth/login')
      .send({ email: 'test@test.com', password: 'password123' });

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('90');
    expect(res.body.error).toEqual({
      code: 'RATE_LIMITED',
      message: 'Too many sign-in attempts. Try again in 2 minutes.',
      details: { retryAfterSeconds: 90, scope: 'account' },
    });
    expect(Object.keys(res.headers).filter((h) => /ratelimit/i.test(h))).toEqual([]);
    expect(res.headers['set-cookie']).toBeUndefined();
  });

  it('a plain 429 from the IP limiter has no Retry-After from the throttle', async () => {
    vi.mocked(authService.loginUser).mockRejectedValue(new RateLimitedError());
    const res = await supertest(app)
      .post('/api/v1/auth/login')
      .send({ email: 'test@test.com', password: 'password123' });
    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeUndefined();
  });
});

describe('EH6: the 429 carries the support contact when one is configured', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const SENTENCE =
    " Signing in on a new device? Use a sign-in code from a device where you're signed in.";
  const contact = config as { supportContact?: string };

  afterEach(() => {
    contact.supportContact = undefined;
  });

  it('puts details.supportContact on the wire, and the message ends with the sentence', async () => {
    contact.supportContact = 'help@the-drop.example';
    // The real error class and message builder; only the service call is stubbed.
    const { throttleMessage } = await import('../../src/modules/auth/login-throttle');
    vi.mocked(authService.loginUser).mockRejectedValue(
      new LoginThrottledError(throttleMessage(90), 90, config.supportContact),
    );

    const res = await supertest(app)
      .post('/api/v1/auth/login')
      .send({ email: 'test@test.com', password: 'password123' });

    expect(res.status).toBe(429);
    expect(res.body.error.details).toEqual({
      retryAfterSeconds: 90,
      scope: 'account',
      supportContact: 'help@the-drop.example',
    });
    expect(res.body.error.message.endsWith(SENTENCE)).toBe(true);
    expect(res.headers['retry-after']).toBe('90');
  });

  it('omits the key when none is configured, and H1 stays as it is', async () => {
    vi.mocked(authService.loginUser).mockRejectedValue(
      new LoginThrottledError(
        'Too many sign-in attempts. Try again in 2 minutes.',
        90,
        config.supportContact,
      ),
    );

    const res = await supertest(app)
      .post('/api/v1/auth/login')
      .send({ email: 'test@test.com', password: 'password123' });

    expect(res.body.error.details).toEqual({ retryAfterSeconds: 90, scope: 'account' });
    expect('supportContact' in res.body.error.details).toBe(false);
  });
});

describe('H3: device cookies are set and expired on every route that issues them', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(deviceRoutes)('$name sets dt_* with the device cookie attributes', async (route) => {
    route.mock(DEVICE_CHANGE);

    const res = await route.send(supertest(app));

    expect(res.status).toBeLessThan(300);
    const cookies = setCookies(res);
    const device = cookies.find((c) => c.startsWith(`${DT_NAME}=`));
    expect(device).toBeDefined();
    expect(device).toContain(`${DT_NAME}=v1.aaaaaaaa.nonce.1.mac`);
    expect(device).toContain('HttpOnly');
    expect(device).toContain('SameSite=Strict');
    expect(device).toContain('Path=/api/v1/auth');
    // Express wants milliseconds: 90 days is 7,776,000 seconds on the wire.
    expect(device).toContain('Max-Age=7776000');
    // NODE_ENV=test: the refresh cookie is not Secure, so neither is this one.
    expect(device).not.toContain('Secure');
    const expired = cookies.find((c) => c.startsWith(`${DT_OLD}=`));
    expect(expired).toBeDefined();
    expect(expired).toContain('Max-Age=0');
    expect(expired).toContain('Path=/api/v1/auth');
  });

  it.each(deviceRoutes)('$name sets no dt_* when the service changes nothing', async (route) => {
    route.mock({ set: null, expire: [] } as never);
    const res = await route.send(supertest(app));
    expect(res.status).toBeLessThan(300);
    expect(setCookies(res).filter((c) => c.startsWith('dt_'))).toEqual([]);
  });
});

describe('H3 under a production config: both cookies are Secure (W1c)', () => {
  const saved = { ...process.env };

  afterEach(() => {
    process.env = { ...saved };
    vi.resetModules();
  });

  it.each(['login', 'register', 'refresh', 'reset-password', 'device-enrolment'])(
    '%s: the refresh cookie and the device cookie both carry Secure',
    async (name) => {
      process.env.NODE_ENV = 'production';
      process.env.FRONTEND_URL = 'https://app.example';
      process.env.LOGIN_THROTTLE_SECRET = 'production-throttle-secret-32-chars!!';
      process.env.SUPPORT_CONTACT = 'support@fixture.example';
      process.env.TRUST_PROXY_HOPS = '1';
      vi.resetModules();
      // A deployed config needs a hop count, but these requests are not about the proxy chain and
      // carry no X-Forwarded-For, which the chain guard would refuse.
      const prodConfig = (await import('../../src/config/index')).config.proxy as {
        trustHops: number;
      };
      prodConfig.trustHops = 0;
      const prodApp = (await import('../../src/app')).createApp();
      const prodService = await import('../../src/modules/auth/auth.service');
      const result = {
        user: USER,
        accessToken: 'at',
        refreshToken: 'rt-1',
        device: DEVICE_CHANGE,
      } as never;
      vi.mocked(prodService.loginUser).mockResolvedValue(result);
      vi.mocked(prodService.registerUser).mockResolvedValue(result);
      vi.mocked(prodService.rotateRefreshToken).mockResolvedValue(result);
      vi.mocked(prodService.resetPassword).mockResolvedValue({ device: DEVICE_CHANGE } as never);
      const prodEnrolment = await import('../../src/modules/auth/device-enrolment.service');
      vi.mocked(prodEnrolment.redeemEnrolment).mockResolvedValue({
        device: DEVICE_CHANGE,
      } as never);
      const route = deviceRoutes.find((r) => r.name === name)!;

      const res = await route.send(supertest(prodApp));

      expect(res.status).toBeLessThan(300);
      const cookies = setCookies(res);
      const device = cookies.find((c) => c.startsWith(`${DT_NAME}=`));
      expect(device, name).toContain('Secure');
      expect(
        cookies.find((c) => c.startsWith(`${DT_OLD}=`)),
        name,
      ).toContain('Secure');
      if (name !== 'reset-password' && name !== 'device-enrolment') {
        expect(cookies.find((c) => c.startsWith('refreshToken='))).toContain('Secure');
      }
    },
  );
});

describe('H4: only dt_* cookies reach the service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  const COOKIES = `refreshToken=rt-0; ${DT_NAME}=value-1; session=abc; dt_short=x; theme=dark`;
  const PRESENTED = { [DT_NAME]: 'value-1' };

  it('login, register and reset pass the filtered jar', async () => {
    for (const route of deviceRoutes.filter((r) => r.name !== 'refresh')) {
      route.mock({ set: null, expire: [] } as never);
      await route.send(supertest(app), COOKIES);
    }
    expect(vi.mocked(authService.loginUser).mock.calls[0]?.[1]).toEqual(PRESENTED);
    expect(vi.mocked(authService.registerUser).mock.calls[0]?.[1]).toEqual(PRESENTED);
    expect(vi.mocked(authService.resetPassword).mock.calls[0]?.[2]).toEqual(PRESENTED);
    expect(vi.mocked(enrolment.redeemEnrolment).mock.calls[0]?.[2]).toEqual(PRESENTED);
  });

  it('refresh passes the raw refresh cookie and the filtered jar, and its body is unchanged', async () => {
    vi.mocked(authService.rotateRefreshToken).mockResolvedValue({
      user: USER,
      accessToken: 'at-new',
      refreshToken: 'rt-new',
      device: DEVICE_CHANGE,
    } as never);

    const res = await supertest(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', COOKIES)
      .set('X-CSRF-Token', '1');

    expect(authService.rotateRefreshToken).toHaveBeenCalledWith('rt-0', PRESENTED);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { accessToken: 'at-new' } });
  });
});

describe('H5: validate runs before the service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('" Victim@X.COM " reaches loginUser as victim@x.com', async () => {
    vi.mocked(authService.loginUser).mockResolvedValue({
      user: USER,
      accessToken: 'at',
      refreshToken: 'rt',
      device: NO_DEVICE_CHANGE,
    });

    await supertest(app)
      .post('/api/v1/auth/login')
      .send({ email: ' Victim@X.COM ', password: 'password123' });

    expect(vi.mocked(authService.loginUser).mock.calls[0]?.[0]).toEqual({
      email: 'victim@x.com',
      password: 'password123',
    });
  });
});
