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
import { settleDetached } from '../../src/utils/detached';
import { logger } from '../../src/utils/logger';
import {
  ConflictError,
  NotImplementedError,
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
    vi.mocked(authService.resetPassword).mockResolvedValue(undefined);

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
    vi.mocked(authService.resetPassword).mockResolvedValue(undefined);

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
