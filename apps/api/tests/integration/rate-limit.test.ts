import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import supertest from 'supertest';

// No rate-limit mock: this file exercises the real limiters.

vi.mock('../../src/modules/auth/auth.service', () => ({
  registerUser: vi.fn(),
  loginUser: vi.fn(),
  rotateRefreshToken: vi.fn(),
  revokeAllUserTokens: vi.fn(),
  loginOrRegisterWithGoogle: vi.fn(),
  requestPasswordReset: vi.fn(),
  resetPassword: vi.fn(),
  signAccessToken: vi.fn((user: { id: string }) => `valid-${user.id}`),
  // Tokens shaped "valid-<userId>" verify; anything else throws, like an expired or forged JWT.
  verifyAccessToken: vi.fn((token: string) => {
    if (!token.startsWith('valid-')) throw new Error('invalid token');
    return { sub: token.slice('valid-'.length), email: 'test@test.com', role: 'USER' };
  }),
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
import { errorHandler } from '../../src/middleware/error-handler';
import { createRateLimiters } from '../../src/middleware/rate-limit';
import { createAuthRouter } from '../../src/modules/auth/auth.router';
import * as authService from '../../src/modules/auth/auth.service';
import * as enrolment from '../../src/modules/auth/device-enrolment.service';
import * as genreService from '../../src/modules/genres/genre.service';
import { LoginThrottledError, UnauthorizedError, ValidationError } from '../../src/utils/errors';

type App = ReturnType<typeof createApp>;

const bearer = (userId: string) => `Bearer valid-${userId}`;

// GET /api/v1/genres is public and cheap, so it only exercises the global limiters.
async function hit(app: App, authorization?: string) {
  const req = supertest(app).get('/api/v1/genres');
  return authorization ? req.set('Authorization', authorization) : req;
}

async function hitN(app: App, n: number, authorization?: string): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 0; i < n; i++) statuses.push((await hit(app, authorization)).status);
  return statuses;
}

function post(app: App, path: string, body: object, authorization?: string) {
  const req = supertest(app).post(path);
  return (authorization ? req.set('Authorization', authorization) : req).send(body);
}

const loginBody = { email: 'test@test.com', password: 'password123' };
const registerBody = { email: 'test@test.com', password: 'password123', displayName: 'Test' };
const authResult = {
  user: { id: 'u1', email: 'test@test.com', displayName: 'Test', role: 'USER', avatarUrl: null },
  accessToken: 'at',
  refreshToken: 'rt',
  device: { set: null, expire: [] },
} as const;

describe('global rate limits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(genreService.listGenreTree).mockResolvedValue([]);
  });

  it('answers the 21st anonymous request with 429, the envelope and legacy headers', async () => {
    const app = createApp();
    const statuses = await hitN(app, 20);
    expect(statuses.every((s) => s === 200)).toBe(true);

    const res = await hit(app);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.headers['x-ratelimit-limit']).toBe('20');
    expect(res.headers['x-ratelimit-remaining']).toBe('0');
    expect(res.headers['x-ratelimit-reset']).toBeDefined();
  });

  it('answers a malformed body from an unlimited client with 400 MALFORMED_REQUEST', async () => {
    const res = await supertest(createApp())
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email":');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MALFORMED_REQUEST');
  });

  it('answers a malformed body from a throttled client with 429, so the body is never parsed', async () => {
    const app = createApp();
    await hitN(app, 20);

    const res = await supertest(app)
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .send('{"email":');
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });

  it('lets a signed-in user past 20 and cuts them off at the 101st request', async () => {
    const app = createApp();
    const token = authService.signAccessToken({ id: 'user-a' } as never);
    const statuses = await hitN(app, 100, `Bearer ${token}`);
    expect(statuses.every((s) => s === 200)).toBe(true);

    const res = await hit(app, `Bearer ${token}`);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.headers['x-ratelimit-limit']).toBe('100');
  });

  it('does not share a bucket between users', async () => {
    const app = createApp();
    await hitN(app, 100, bearer('user-a'));
    expect((await hit(app, bearer('user-a'))).status).toBe(429);
    expect((await hit(app, bearer('user-b'))).status).toBe(200);
  });

  it('keeps signed-in traffic out of the anonymous IP bucket', async () => {
    const app = createApp();
    await hitN(app, 30, bearer('user-a'));
    expect((await hit(app)).status).toBe(200);
  });

  it('treats an invalid bearer as anonymous and IP-limits it', async () => {
    const app = createApp();
    const statuses = await hitN(app, 20, 'Bearer forged-token');
    expect(statuses.every((s) => s === 200)).toBe(true);

    const res = await hit(app, 'Bearer forged-token');
    expect(res.status).toBe(429);
    expect(res.headers['x-ratelimit-limit']).toBe('20');
    // The IP bucket is shared with truly anonymous requests.
    expect((await hit(app)).status).toBe(429);
  });

  it('never limits the health check and does not count it against the IP bucket', async () => {
    const app = createApp();
    for (let i = 0; i < 30; i++) {
      const res = await supertest(app).get('/api/v1/health');
      expect(res.status).toBe(200);
    }
    expect((await hit(app)).status).toBe(200);
  });

  it('starts empty for a new createApp()', async () => {
    const first = createApp();
    await hitN(first, 20);
    expect((await hit(first)).status).toBe(429);

    const second = createApp();
    expect((await hit(second)).status).toBe(200);
  });
});

// These requests carry a valid bearer so they stay out of the 20/min anonymous bucket and
// the credential and signup limiters are what get tested.
describe('credential and signup limits', () => {
  const as = bearer('user-a');

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('answers the 11th failed login with 429', async () => {
    const app = createApp();
    vi.mocked(authService.loginUser).mockRejectedValue(new UnauthorizedError('bad credentials'));

    for (let i = 0; i < 10; i++) {
      expect((await post(app, '/api/v1/auth/login', loginBody, as)).status).toBe(401);
    }
    const res = await post(app, '/api/v1/auth/login', loginBody, as);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.headers['x-ratelimit-limit']).toBe('10');
    expect(authService.loginUser).toHaveBeenCalledTimes(10);
  });

  it('does not count successful logins', async () => {
    const app = createApp();
    vi.mocked(authService.loginUser).mockResolvedValue(authResult);

    for (let i = 0; i < 15; i++) {
      expect((await post(app, '/api/v1/auth/login', loginBody, as)).status).toBe(200);
    }

    // Ten failures are still allowed afterwards, the 11th is cut.
    vi.mocked(authService.loginUser).mockRejectedValue(new UnauthorizedError('bad credentials'));
    for (let i = 0; i < 10; i++) {
      expect((await post(app, '/api/v1/auth/login', loginBody, as)).status).toBe(401);
    }
    expect((await post(app, '/api/v1/auth/login', loginBody, as)).status).toBe(429);
  });

  it('counts failures on google and reset-password in the same per-IP store', async () => {
    const app = createApp();
    vi.mocked(authService.loginOrRegisterWithGoogle).mockRejectedValue(
      new UnauthorizedError('bad token'),
    );
    vi.mocked(authService.resetPassword).mockRejectedValue(new UnauthorizedError('bad token'));
    const resetBody = { token: 'x', newPassword: 'password123' };

    for (let i = 0; i < 5; i++) {
      expect((await post(app, '/api/v1/auth/google', { idToken: 'x' }, as)).status).toBe(401);
      expect((await post(app, '/api/v1/auth/reset-password', resetBody, as)).status).toBe(401);
    }
    expect((await post(app, '/api/v1/auth/google', { idToken: 'x' }, as)).status).toBe(429);
    expect((await post(app, '/api/v1/auth/reset-password', resetBody, as)).status).toBe(429);
  });

  it('EH3: counts the failures of device-enrolment in the credential store, so the 11th is a 429', async () => {
    const app = createApp();
    vi.mocked(enrolment.redeemEnrolment).mockRejectedValue(
      new ValidationError('Invalid or expired code'),
    );
    const body = { email: 'test@test.com', code: 'ABCDE-FGHJK' };

    for (let i = 0; i < 10; i++) {
      expect((await post(app, '/api/v1/auth/device-enrolment', body, as)).status).toBe(400);
    }
    const res = await post(app, '/api/v1/auth/device-enrolment', body, as);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(res.headers['x-ratelimit-limit']).toBe('10');
    expect(enrolment.redeemEnrolment).toHaveBeenCalledTimes(10);
  });

  it('EH3: shares the credential budget with login, and a successful redemption costs none', async () => {
    const app = createApp();
    vi.mocked(authService.loginUser).mockRejectedValue(new UnauthorizedError('bad credentials'));
    vi.mocked(enrolment.redeemEnrolment).mockResolvedValue({ device: { set: null, expire: [] } });
    const body = { email: 'test@test.com', code: 'ABCDE-FGHJK' };

    for (let i = 0; i < 15; i++) {
      expect((await post(app, '/api/v1/auth/device-enrolment', body, as)).status).toBe(200);
    }
    for (let i = 0; i < 10; i++) {
      expect((await post(app, '/api/v1/auth/login', loginBody, as)).status).toBe(401);
    }
    expect((await post(app, '/api/v1/auth/device-enrolment', body, as)).status).toBe(429);
  });

  it('answers the 11th register with 429 whether earlier ones succeeded or failed', async () => {
    const app = createApp();
    vi.mocked(authService.registerUser).mockResolvedValue(authResult);

    for (let i = 0; i < 5; i++) {
      expect((await post(app, '/api/v1/auth/register', registerBody, as)).status).toBe(201);
    }
    for (let i = 0; i < 5; i++) {
      const bad = { ...registerBody, email: 'bad' };
      expect((await post(app, '/api/v1/auth/register', bad, as)).status).toBe(400);
    }
    const res = await post(app, '/api/v1/auth/register', registerBody, as);
    expect(res.status).toBe(429);
    expect(res.headers['x-ratelimit-limit']).toBe('10');
  });

  it('counts every forgot-password request even though it always returns 200', async () => {
    const app = createApp();
    vi.mocked(authService.requestPasswordReset).mockResolvedValue(undefined);
    const body = { email: 'test@test.com' };

    for (let i = 0; i < 10; i++) {
      expect((await post(app, '/api/v1/auth/forgot-password', body, as)).status).toBe(200);
    }
    expect((await post(app, '/api/v1/auth/forgot-password', body, as)).status).toBe(429);
  });
});

// ---------------------------------------------------------------------------------------------
// Bypass regressions. The router layer is tested alone (no slash guard, no cross-site guard) to
// show each fix holds without the defense-in-depth middleware.
// ---------------------------------------------------------------------------------------------

function createBareAuthApp(withIdentity = false): App {
  const limiters = createRateLimiters();
  const app = express();
  app.use(express.json());
  if (withIdentity) app.use(limiters.byIdentity);
  app.use('/api/v1/auth', createAuthRouter(limiters));
  app.use(errorHandler);
  return app;
}

const resetBody = { token: 'x', newPassword: 'password123' };

function mockFailures(): void {
  vi.mocked(authService.loginUser).mockRejectedValue(new UnauthorizedError('bad'));
  vi.mocked(authService.loginOrRegisterWithGoogle).mockRejectedValue(new UnauthorizedError('bad'));
  vi.mocked(authService.resetPassword).mockRejectedValue(new UnauthorizedError('bad'));
}

const credentialVariants: Array<[string, string, object, () => unknown]> = [
  ['//login', '/api/v1/auth//login', loginBody, () => authService.loginUser],
  ['/API/V1/AUTH//LOGIN', '/API/V1/AUTH//LOGIN', loginBody, () => authService.loginUser],
  [
    '//google',
    '/api/v1/auth//google',
    { idToken: 'x' },
    () => authService.loginOrRegisterWithGoogle,
  ],
  ['//reset-password', '/api/v1/auth//reset-password', resetBody, () => authService.resetPassword],
];

describe('the auth router limits every path variant on its own', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFailures();
  });

  it.each(credentialVariants)(
    '%s gets 429 on the 11th failure and the controller runs at most 10 times',
    async (_name, path, body, controller) => {
      const app = createBareAuthApp();

      for (let i = 0; i < 10; i++) {
        expect((await post(app, path, body)).status).toBe(401);
      }
      const res = await post(app, path, body);
      expect(res.status).toBe(429);
      expect(res.body.error.code).toBe('RATE_LIMITED');
      expect(controller()).toHaveBeenCalledTimes(10);
    },
  );

  it('cuts the 11th //register at 429 regardless of outcome', async () => {
    const app = createBareAuthApp();
    vi.mocked(authService.registerUser).mockResolvedValue(authResult);

    for (let i = 0; i < 10; i++) {
      expect((await post(app, '/api/v1/auth//register', registerBody)).status).toBe(201);
    }
    expect((await post(app, '/api/v1/auth//register', registerBody)).status).toBe(429);
    expect(authService.registerUser).toHaveBeenCalledTimes(10);
  });

  it('cuts the 11th //forgot-password at 429', async () => {
    const app = createBareAuthApp();
    vi.mocked(authService.requestPasswordReset).mockResolvedValue(undefined);
    const body = { email: 'test@test.com' };

    for (let i = 0; i < 10; i++) {
      expect((await post(app, '/api/v1/auth//forgot-password', body)).status).toBe(200);
    }
    expect((await post(app, '/api/v1/auth//forgot-password', body)).status).toBe(429);
    expect(authService.requestPasswordReset).toHaveBeenCalledTimes(10);
  });

  it('still cuts //login at 10 when the attacker sends their own valid bearer', async () => {
    const app = createBareAuthApp(true);

    for (let i = 0; i < 10; i++) {
      const res = await post(app, '/api/v1/auth//login', loginBody, bearer('attacker'));
      expect(res.status).toBe(401);
    }
    const res = await post(app, '/api/v1/auth//login', loginBody, bearer('attacker'));
    expect(res.status).toBe(429);
    expect(authService.loginUser).toHaveBeenCalledTimes(10);
  });

  it('shares one bucket across /login, /login/ and /LOGIN', async () => {
    const app = createBareAuthApp();

    for (let i = 0; i < 5; i++) {
      expect((await post(app, '/api/v1/auth/login', loginBody)).status).toBe(401);
    }
    for (let i = 0; i < 5; i++) {
      expect((await post(app, '/api/v1/auth/login/', loginBody)).status).toBe(401);
    }
    expect((await post(app, '/api/v1/auth/LOGIN', loginBody)).status).toBe(429);
  });

  it('shares one credential budget across login, google and reset-password', async () => {
    const app = createBareAuthApp();

    for (let i = 0; i < 4; i++) {
      expect((await post(app, '/api/v1/auth/login', loginBody)).status).toBe(401);
      expect((await post(app, '/api/v1/auth/google', { idToken: 'x' })).status).toBe(401);
    }
    for (let i = 0; i < 2; i++) {
      expect((await post(app, '/api/v1/auth/reset-password', resetBody)).status).toBe(401);
    }
    expect((await post(app, '/api/v1/auth/login', loginBody)).status).toBe(429);
  });
});

describe('the full app rejects // variants before any controller', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFailures();
  });

  const everyVariant: Array<[string, object]> = [
    ['/api/v1/auth//login', loginBody],
    ['/API/V1/AUTH//LOGIN', loginBody],
    ['/api/v1/auth//google', { idToken: 'x' }],
    ['/api/v1/auth//reset-password', resetBody],
    ['/api/v1/auth//register', registerBody],
    ['/api/v1/auth//forgot-password', { email: 'test@test.com' }],
  ];

  it.each(everyVariant)('%s returns the JSON 404 and calls no controller', async (path, body) => {
    const app = createApp();
    const res = await post(app, path, body);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(authService.loginUser).not.toHaveBeenCalled();
    expect(authService.loginOrRegisterWithGoogle).not.toHaveBeenCalled();
    expect(authService.resetPassword).not.toHaveBeenCalled();
    expect(authService.registerUser).not.toHaveBeenCalled();
    expect(authService.requestPasswordReset).not.toHaveBeenCalled();
  });

  it('leaves // in the query string alone', async () => {
    vi.mocked(genreService.listGenreTree).mockResolvedValue([]);
    const res = await supertest(createApp()).get('/api/v1/genres?next=https://x');

    expect(res.status).toBe(200);
  });
});

describe('cross-site requests spend no budget', () => {
  const FRONTEND = 'https://app.example.com';
  const mutableConfig = config as { frontendUrl: string | undefined };
  const originalFrontendUrl = mutableConfig.frontendUrl;

  beforeEach(() => {
    vi.clearAllMocks();
    mutableConfig.frontendUrl = FRONTEND;
    mockFailures();
  });

  afterEach(() => {
    mutableConfig.frontendUrl = originalFrontendUrl;
  });

  const sameOrigin = (app: App, path: string, body: object) =>
    supertest(app).post(path).set('Sec-Fetch-Site', 'same-origin').send(body);

  // Run against the router alone (requireSameOrigin must be doing the work) and the full app.
  const targets: Array<[string, () => App]> = [
    ['router alone', () => createBareAuthApp()],
    ['full app', () => createApp()],
  ];

  describe.each(targets)('%s', (_label, build) => {
    it.each([
      ['/api/v1/auth/login', loginBody],
      ['/api/v1/auth/google', { idToken: 'x' }],
      ['/api/v1/auth/reset-password', resetBody],
    ] as Array<[string, object]>)(
      '30 cross-site POSTs to %s get 403 and the 10 same-origin failures after are allowed',
      async (path, body) => {
        const app = build();

        for (let i = 0; i < 30; i++) {
          const res = await supertest(app)
            .post(path)
            .set('Sec-Fetch-Site', 'cross-site')
            .send(body);
          expect(res.status).toBe(403);
        }
        for (let i = 0; i < 10; i++) {
          expect((await sameOrigin(app, path, body)).status).toBe(401);
        }
        expect((await sameOrigin(app, path, body)).status).toBe(429);
      },
    );

    it('N3: 30 cross-site POSTs to device-enrolment get 403 and the 10 same-origin failures after are allowed', async () => {
      const app = build();
      vi.mocked(enrolment.redeemEnrolment).mockRejectedValue(new ValidationError('bad'));
      const body = { email: 'test@test.com', code: 'ABCDE-FGHJK' };

      for (let i = 0; i < 30; i++) {
        const res = await supertest(app)
          .post('/api/v1/auth/device-enrolment')
          .set('Sec-Fetch-Site', 'cross-site')
          .send(body);
        expect(res.status).toBe(403);
      }
      for (let i = 0; i < 10; i++) {
        expect((await sameOrigin(app, '/api/v1/auth/device-enrolment', body)).status).toBe(400);
      }
      expect((await sameOrigin(app, '/api/v1/auth/device-enrolment', body)).status).toBe(429);
      expect(enrolment.redeemEnrolment).toHaveBeenCalledTimes(10);
    });

    it.each([
      ['/api/v1/auth/register', registerBody],
      ['/api/v1/auth/forgot-password', { email: 'test@test.com' }],
    ] as Array<[string, object]>)(
      'cross-site text/plain POSTs to %s get 403, not 400, and cost no budget',
      async (path, good) => {
        const app = build();
        vi.mocked(authService.registerUser).mockResolvedValue(authResult);
        vi.mocked(authService.requestPasswordReset).mockResolvedValue(undefined);

        for (let i = 0; i < 30; i++) {
          const res = await supertest(app)
            .post(path)
            .set('Sec-Fetch-Site', 'cross-site')
            .set('Content-Type', 'text/plain')
            .send('garbage');
          expect(res.status).toBe(403);
        }
        for (let i = 0; i < 10; i++) {
          expect((await sameOrigin(app, path, good)).status).toBeLessThan(300);
        }
        expect((await sameOrigin(app, path, good)).status).toBe(429);
      },
    );

    it('a wrong Origin gets 403 without spending credential budget', async () => {
      const app = build();

      // 9 keeps the full app under its 20/min anonymous bucket, which does count an Origin-only
      // request (no Sec-Fetch-Site) alongside the 11 same-origin attempts below.
      for (let i = 0; i < 9; i++) {
        const res = await supertest(app)
          .post('/api/v1/auth/login')
          .set('Origin', 'https://evil.example')
          .send(loginBody);
        expect(res.status).toBe(403);
      }
      for (let i = 0; i < 10; i++) {
        expect((await sameOrigin(app, '/api/v1/auth/login', loginBody)).status).toBe(401);
      }
      expect((await sameOrigin(app, '/api/v1/auth/login', loginBody)).status).toBe(429);
    });

    it('forgot and reset reject cross-site requests and accept same-origin ones', async () => {
      const app = build();
      vi.mocked(authService.requestPasswordReset).mockResolvedValue(undefined);
      vi.mocked(authService.resetPassword).mockResolvedValue({ device: { set: null, expire: [] } });
      const forgot = '/api/v1/auth/forgot-password';
      const reset = '/api/v1/auth/reset-password';

      const xForgot = await supertest(app)
        .post(forgot)
        .set('Sec-Fetch-Site', 'cross-site')
        .send({ email: 'test@test.com' });
      const xReset = await supertest(app)
        .post(reset)
        .set('Sec-Fetch-Site', 'cross-site')
        .send(resetBody);
      expect(xForgot.status).toBe(403);
      expect(xReset.status).toBe(403);

      expect((await sameOrigin(app, forgot, { email: 'test@test.com' })).status).toBe(200);
      expect((await sameOrigin(app, reset, resetBody)).status).toBe(200);
    });
  });
});

describe('rejectCrossSiteFetch in the full app', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(genreService.listGenreTree).mockResolvedValue([]);
  });

  it('25 cross-site GETs get 403 and leave the anonymous budget untouched', async () => {
    const app = createApp();

    for (let i = 0; i < 25; i++) {
      const res = await supertest(app).get('/api/v1/genres').set('Sec-Fetch-Site', 'cross-site');
      expect(res.status).toBe(403);
    }
    const statuses = await hitN(app, 20);
    expect(statuses.every((s) => s === 200)).toBe(true);
  });

  it('rejects same-site GETs too', async () => {
    const res = await supertest(createApp())
      .get('/api/v1/genres')
      .set('Sec-Fetch-Site', 'same-site');
    expect(res.status).toBe(403);
  });

  it('passes Sec-Fetch-Site none, an absent header, and health', async () => {
    const app = createApp();

    const none = await supertest(app).get('/api/v1/genres').set('Sec-Fetch-Site', 'none');
    expect(none.status).toBe(200);
    expect((await hit(app)).status).toBe(200);
    expect((await supertest(app).get('/api/v1/health')).status).toBe(200);
  });
});

describe('H2: the per-account throttle 429 does not spend the per-IP credential budget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const as = bearer('user-h2'); // the anonymous 20/min limiter would cut a run this long first

  it('11 throttle 429s, then a 401, is still allowed; 401s still count', async () => {
    const app = createApp();
    const throttled = new LoginThrottledError(
      'Too many sign-in attempts. Try again in 30 seconds.',
      30,
    );
    vi.mocked(authService.loginUser).mockRejectedValue(throttled);

    for (let i = 0; i < 11; i++) {
      const res = await post(app, '/api/v1/auth/login', loginBody, as);
      // The throttle's own 429, not the IP limiter's: it carries the details and Retry-After.
      expect(res.status).toBe(429);
      expect(res.body.error.details).toEqual({ retryAfterSeconds: 30, scope: 'account' });
      expect(res.headers['retry-after']).toBe('30');
    }

    vi.mocked(authService.loginUser).mockRejectedValue(new UnauthorizedError('bad credentials'));
    for (let i = 0; i < 10; i++) {
      expect((await post(app, '/api/v1/auth/login', loginBody, as)).status).toBe(401);
    }
    const cut = await post(app, '/api/v1/auth/login', loginBody, as);
    expect(cut.status).toBe(429);
    // The IP limiter's own 429: no throttle details (it sets its own Retry-After).
    expect(cut.body.error.details).toBeUndefined();
  });
});
