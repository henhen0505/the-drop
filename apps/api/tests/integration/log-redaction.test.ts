import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import supertest from 'supertest';
import { DrizzleQueryError } from 'drizzle-orm';
import pino from 'pino';
import type { IncomingMessage, ServerResponse } from 'node:http';

// Captures every line the shared logger writes. The real logger is silent under test, so the
// mock rebuilds it from the production options at info level, writing to this array.
const captured = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock('../../src/utils/logger', async () => {
  const actual =
    await vi.importActual<typeof import('../../src/utils/logger')>('../../src/utils/logger');
  const stream = {
    write(line: string): void {
      captured.lines.push(line);
    },
  };
  const logger = pino({ ...actual.loggerOptions, level: 'info', transport: undefined }, stream);
  return { ...actual, logger };
});

// See auth.test.ts: the limiters would trip on the shared loopback address.
vi.mock('../../src/middleware/rate-limit', () => import('../helpers/no-rate-limit'));
vi.mock('../../src/modules/auth/auth.service', () => ({
  registerUser: vi.fn(),
  loginUser: vi.fn(),
  rotateRefreshToken: vi.fn(),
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

vi.mock('../../src/modules/auth/device-enrolment.service', () => ({
  createEnrolment: vi.fn(),
  redeemEnrolment: vi.fn(),
}));
vi.mock('../../src/modules/admin/admin-user.service', () => ({
  listAdminUsers: vi.fn(),
  getAdminUser: vi.fn(),
  updateUserRole: vi.fn(),
  createSignInLink: vi.fn(),
}));
vi.mock('../../src/modules/users/current-role', () => ({ getCurrentRole: vi.fn() }));

import { createApp } from '../../src/app';
import { logger, SAFE_REQUEST_HEADERS } from '../../src/utils/logger';
import { config } from '../../src/config/index';
import * as authService from '../../src/modules/auth/auth.service';
import * as enrolment from '../../src/modules/auth/device-enrolment.service';
import * as adminUserService from '../../src/modules/admin/admin-user.service';
import * as currentRole from '../../src/modules/users/current-role';

const app = createApp();

const SECRET_ACCESS = 'SECRET_ACCESS';
const SECRET_REFRESH = 'SECRET_REFRESH';
const SECRET_NEW_REFRESH = 'SECRET_NEW_REFRESH';
const SECRET_PASSWORD = 'SECRET_PASSWORD_hunter2';
const SECRET_TOKEN_HASH = 'SECRET_TOKEN_HASH_abc123';
const SECRET_PW_COMMA = 'SECRET_PW_COMMA';
const SECRET_PW_STRICT = 'SECRET_PW_STRICT';
const SECRET_RESET_TOKEN = 'SECRET_RESET_TOKEN';
const SECRET_DEVICE_IN = 'SECRET_DEVICE_COOKIE_IN';
const SECRET_DEVICE_OUT = 'SECRET_DEVICE_COOKIE_OUT';
const SECRET_ID_TOKEN = 'SECRET_ID_TOKEN';
const SECRETS = [
  SECRET_DEVICE_IN,
  SECRET_DEVICE_OUT,
  SECRET_PW_COMMA,
  SECRET_PW_STRICT,
  SECRET_RESET_TOKEN,
  SECRET_ID_TOKEN,
  SECRET_ACCESS,
  SECRET_REFRESH,
  SECRET_NEW_REFRESH,
  SECRET_PASSWORD,
  SECRET_TOKEN_HASH,
];

const user = { id: 'u1', email: 'test@test.com', displayName: 'T', role: 'USER', avatarUrl: null };

function output(): string {
  return captured.lines.join('');
}

// Checks the captured log and, when given, the response the client received.
function expectNoSecrets(res?: { body: unknown; text: string }): void {
  const out = output() + (res ? JSON.stringify(res.body) + res.text : '');
  for (const secret of SECRETS) expect(out, secret).not.toContain(secret);
}

function linesWithMsg(msg: string): Record<string, unknown>[] {
  return captured.lines
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .filter((l) => l.msg === msg);
}

function requestLine(): Record<string, unknown> {
  const line = captured.lines
    .map((l) => JSON.parse(l) as Record<string, unknown>)
    .find((l) => l.msg === 'request completed');
  if (!line) throw new Error('no request completed line was logged');
  return line;
}

describe('log redaction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    captured.lines.length = 0;
  });

  it('keeps Authorization and Cookie request headers out of the request line', async () => {
    const res = await supertest(app)
      .get('/api/v1/auth/nonexistent')
      .set('Authorization', `Bearer ${SECRET_ACCESS}`)
      .set('Cookie', `refreshToken=${SECRET_REFRESH}`)
      .set('User-Agent', 'vitest-agent');

    const line = requestLine();
    expect(line.res).toMatchObject({ statusCode: res.status });
    expect(line.req).toMatchObject({ method: 'GET', url: '/api/v1/auth/nonexistent' });
    expectNoSecrets();
  });

  it('keeps the Set-Cookie refresh token out of the response line, and still logs the request', async () => {
    vi.mocked(authService.rotateRefreshToken).mockResolvedValue({
      user,
      accessToken: 'at-new',
      refreshToken: SECRET_NEW_REFRESH,
      device: { set: null, expire: [] },
    } as never);

    const res = await supertest(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', `refreshToken=${SECRET_REFRESH}`)
      .set('Authorization', `Bearer ${SECRET_ACCESS}`)
      .set('X-CSRF-Token', '1');

    // The cookie really is set, so a leak would have been possible.
    expect(String(res.headers['set-cookie'])).toContain(SECRET_NEW_REFRESH);
    expect(res.status).toBe(200);
    const line = requestLine();
    expect(line.req).toMatchObject({ method: 'POST', url: '/api/v1/auth/refresh' });
    expect(line.res).toMatchObject({ statusCode: 200 });
    expectNoSecrets();
  });

  it('keeps a login password and the Set-Cookie refresh token out of the log (success path)', async () => {
    vi.mocked(authService.loginUser).mockResolvedValue({
      user,
      accessToken: 'at-1',
      refreshToken: SECRET_NEW_REFRESH,
      device: { set: null, expire: [] },
    } as never);

    const res = await supertest(app)
      .post('/api/v1/auth/login')
      .send({ email: 'test@test.com', password: SECRET_PASSWORD });

    expect(res.status).toBe(200);
    expectNoSecrets();
  });

  it('H6: keeps device cookie values, in and out, out of the log', async () => {
    vi.mocked(authService.loginUser).mockResolvedValue({
      user,
      accessToken: 'at-1',
      refreshToken: SECRET_NEW_REFRESH,
      device: { set: { name: 'dt_0123456789abcdef', value: SECRET_DEVICE_OUT }, expire: [] },
    } as never);

    const res = await supertest(app)
      .post('/api/v1/auth/login')
      .set('Cookie', `dt_fedcba9876543210=${SECRET_DEVICE_IN}`)
      .send({ email: 'test@test.com', password: SECRET_PASSWORD });

    // The cookie really is set, so a leak would have been possible.
    expect(String(res.headers['set-cookie'])).toContain(SECRET_DEVICE_OUT);
    expect(res.status).toBe(200);
    requestLine();
    expectNoSecrets();
  });

  it('EH5: a code in a redemption body, and the code and link in the 201 bodies, never reach the log', async () => {
    const CODE_IN = 'SECRETCODEIN12';
    const CODE_OUT = 'QQQQQWWWWW';
    vi.mocked(enrolment.redeemEnrolment).mockResolvedValue({
      device: { set: { name: 'dt_0123456789abcdef', value: SECRET_DEVICE_OUT }, expire: [] },
    });
    vi.mocked(enrolment.createEnrolment).mockResolvedValue({
      code: CODE_OUT,
      expiresAt: new Date('2026-12-08T22:00:00Z'),
      accountEmail: 'test@test.com',
    });
    vi.mocked(adminUserService.createSignInLink).mockResolvedValue({
      link: `https://app.example/sign-in-code#code=${CODE_OUT}`,
      accountEmail: 'test@test.com',
      expiresAt: new Date('2026-12-09T21:00:00Z'),
    });
    const bodies: string[] = [];

    const redeemed = await supertest(app)
      .post('/api/v1/auth/device-enrolment')
      .send({ email: 'test@test.com', code: CODE_IN });
    const created = await supertest(app)
      .post('/api/v1/auth/sign-in-codes')
      .set('Authorization', `Bearer ${SECRET_ACCESS}`)
      .set('Cookie', `refreshToken=${SECRET_REFRESH}`);
    vi.mocked(authService.verifyAccessToken).mockReturnValueOnce({
      sub: 'admin-1',
      email: 'a@test.com',
      role: 'ADMIN',
    });
    vi.mocked(currentRole.getCurrentRole).mockResolvedValueOnce('ADMIN');
    const linked = await supertest(app)
      .post('/api/v1/admin/users/11111111-1111-4111-8111-111111111111/device-enrolment')
      .set('Authorization', `Bearer ${SECRET_ACCESS}`);
    for (const res of [redeemed, created, linked]) bodies.push(res.text);

    // The values really are in the responses, so a leak would have been possible.
    expect(redeemed.status).toBe(200);
    expect(created.status).toBe(201);
    expect(linked.status).toBe(201);
    expect(bodies[1]).toContain('QQQQQ-WWWWW');
    expect(bodies[2]).toContain(CODE_OUT);
    const out = output();
    expect(out).toContain('/api/v1/auth/sign-in-codes');
    for (const secret of [CODE_IN, CODE_OUT, 'QQQQQ-WWWWW', SECRET_DEVICE_OUT]) {
      expect(out, secret).not.toContain(secret);
    }
    expectNoSecrets();
  });

  it('keeps query parameters of a failed statement out of an unhandled-error line', async () => {
    const dbErr = new DrizzleQueryError(
      'select "id" from "refresh_tokens" where "token_hash" = $1',
      [SECRET_TOKEN_HASH],
      new Error('connection terminated'),
    );
    vi.mocked(authService.rotateRefreshToken).mockRejectedValue(dbErr);

    const res = await supertest(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', 'refreshToken=unrelated')
      .set('X-CSRF-Token', '1');

    expect(res.status).toBe(500);
    const errLine = captured.lines
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((l) => l.msg === 'Unhandled error');
    // The failure is still logged with its statement, only the values go.
    expect(JSON.stringify(errLine)).toContain('token_hash');
    expect(res.body.error.details).toBeUndefined();
    expectNoSecrets(res);
  });

  it('logs only allow-listed request and response headers', async () => {
    await supertest(app)
      .get('/api/v1/health')
      .set('Proxy-Authorization', 'Basic SECRET_PROXY')
      .set('X-Api-Key', 'SECRET_API_KEY')
      .set('Authorization', `Bearer ${SECRET_ACCESS}`)
      .set('User-Agent', 'vitest-agent');

    const line = requestLine() as {
      req: { headers: Record<string, unknown> };
      res: { headers: Record<string, unknown> };
    };
    for (const name of Object.keys(line.req.headers)) {
      expect(SAFE_REQUEST_HEADERS, name).toContain(name);
    }
    for (const name of Object.keys(line.res.headers)) {
      expect(['content-type', 'content-length'], name).toContain(name);
    }
    expect(line.req.headers['user-agent']).toBe('vitest-agent');
    expect(output()).not.toContain('SECRET_PROXY');
    expect(output()).not.toContain('SECRET_API_KEY');
  });

  describe('DEV_EXPOSE_ERROR_DETAILS', () => {
    const devOnly = config.devOnly as { exposeErrorDetails: boolean };
    afterEach(() => {
      devOnly.exposeErrorDetails = false;
    });

    it('returns details on a 500 only when the flag is on', async () => {
      devOnly.exposeErrorDetails = true;
      vi.mocked(authService.rotateRefreshToken).mockRejectedValue(new Error('visible in dev'));
      const res = await supertest(app)
        .post('/api/v1/auth/refresh')
        .set('Cookie', 'refreshToken=unrelated')
        .set('X-CSRF-Token', '1');
      expect(res.status).toBe(500);
      expect(res.body.error.details).toContain('visible in dev');
    });
  });

  describe('malformed request bodies', () => {
    function expectRejected(
      res: supertest.Response,
      status: number,
      code: string,
      type: string,
    ): void {
      expect(res.status).toBe(status);
      expect(res.body.error.code).toBe(code);
      expect(res.body.error.details).toBeUndefined();
      expectNoSecrets(res);
      const rejected = linesWithMsg('Rejected malformed request');
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatchObject({ event: 'request_rejected', type, status });
      expect(rejected[0]).not.toHaveProperty('err');
      expect(linesWithMsg('Unhandled error')).toHaveLength(0);
    }

    it('login with a trailing comma: 400 MALFORMED_REQUEST, no password anywhere', async () => {
      const res = await supertest(app)
        .post('/api/v1/auth/login')
        .set('Content-Type', 'application/json')
        .send(`{"email":"a@b.co","password":"${SECRET_PW_COMMA}",}`);
      expectRejected(res, 400, 'MALFORMED_REQUEST', 'entity.parse.failed');
    });

    for (const path of ['/login', '/reset-password', '/google']) {
      it(`strict-mode violation on ${path}: 400 MALFORMED_REQUEST`, async () => {
        const res = await supertest(app)
          .post(`/api/v1/auth${path}`)
          .set('Content-Type', 'application/json')
          .send(SECRET_PW_STRICT);
        expectRejected(res, 400, 'MALFORMED_REQUEST', 'entity.parse.failed');
      });
    }

    it('malformed body: the request line is still written (logger runs before the parser)', async () => {
      await supertest(app)
        .post('/api/v1/auth/login')
        .set('Content-Type', 'application/json')
        .send('{"password":"x",}');
      const line = requestLine() as { res: { statusCode: number } };
      expect(line.res.statusCode).toBe(400);
    });

    it('a 120 kB JSON body: 413 PAYLOAD_TOO_LARGE', async () => {
      const res = await supertest(app)
        .post('/api/v1/auth/reset-password')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ token: SECRET_RESET_TOKEN, pad: 'x'.repeat(120_000) }));
      expectRejected(res, 413, 'PAYLOAD_TOO_LARGE', 'entity.too.large');
    });

    it('an unsupported charset: 415 UNSUPPORTED_MEDIA_TYPE', async () => {
      const res = await supertest(app)
        .post('/api/v1/auth/login')
        .set('Content-Type', 'application/json; charset=klingon')
        .send(`{"password":"${SECRET_PW_COMMA}"}`);
      expectRejected(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'charset.unsupported');
    });

    it('a malformed URL escape: 400 MALFORMED_REQUEST', async () => {
      const res = await supertest(app).get('/api/v1/events/%E0%A4%A');
      expectRejected(res, 400, 'MALFORMED_REQUEST', 'uri.malformed');
    });
  });

  it('redacts raw headers if a call site ever logs them directly', () => {
    const headers = {
      authorization: `Bearer ${SECRET_ACCESS}`,
      cookie: `refreshToken=${SECRET_REFRESH}`,
    };
    logger.info({ req: { headers } }, 'a');
    logger.info({ request: { headers } }, 'b');
    logger.info({ headers }, 'c');
    logger.info({ ctx: { headers } }, 'd');
    logger.info(
      { res: { headers: { 'set-cookie': [`refreshToken=${SECRET_NEW_REFRESH}`] } } },
      'e',
    );
    expect(captured.lines).toHaveLength(5);
    expectNoSecrets();
  });

  describe('call sites that log a raw request, headers or error', () => {
    // A bare node handler with no pino-http, the way a stray `logger.info({ req })` would see it.
    async function logFromHandler(fn: (req: IncomingMessage) => void): Promise<void> {
      await supertest((req: IncomingMessage, res: ServerResponse) => {
        (req as unknown as { cookies: unknown }).cookies = { refreshToken: SECRET_REFRESH };
        fn(req);
        res.end('ok');
      })
        .get('/x')
        .set('Authorization', `Bearer ${SECRET_ACCESS}`)
        .set('Cookie', `refreshToken=${SECRET_REFRESH}`);
    }

    it('logger.info({ req }) drops rawHeaders, cookies and credential headers', async () => {
      await logFromHandler((req) => logger.info({ req }, 'raw req'));
      expect(captured.lines).toHaveLength(1);
      expectNoSecrets();
    });

    it('logger.info({ request: req }) is covered too', async () => {
      await logFromHandler((req) => logger.info({ request: req }, 'raw request'));
      expectNoSecrets();
    });

    it('logger.info({ headers: req.headers }) is covered too', async () => {
      await logFromHandler((req) => logger.info({ headers: req.headers }, 'raw headers'));
      expectNoSecrets();
    });

    it('catches capitalised and nested header names', () => {
      logger.info({ headers: { Authorization: `Bearer ${SECRET_ACCESS}` } }, 'a');
      logger.info({ ctx: { headers: { Authorization: `Bearer ${SECRET_ACCESS}` } } }, 'b');
      logger.info({ ctx: { headers: { 'Set-Cookie': `refreshToken=${SECRET_REFRESH}` } } }, 'c');
      logger.info({ ctx: { cookies: { refreshToken: SECRET_REFRESH } } }, 'd');
      logger.info({ password: SECRET_PASSWORD, refreshToken: SECRET_REFRESH }, 'e');
      expect(captured.lines).toHaveLength(5);
      expectNoSecrets();
    });

    it('serializes an error logged under the `error` key', () => {
      const dbErr = new DrizzleQueryError('select 1 where x = $1', [SECRET_TOKEN_HASH]);
      logger.error({ error: dbErr }, 'failed');
      expect(captured.lines).toHaveLength(1);
      expectNoSecrets();
    });
  });
});
