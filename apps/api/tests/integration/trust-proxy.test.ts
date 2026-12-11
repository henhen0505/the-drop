import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import supertest from 'supertest';
import pino from 'pino';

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
import * as authService from '../../src/modules/auth/auth.service';
import * as genreService from '../../src/modules/genres/genre.service';
import { UnauthorizedError } from '../../src/utils/errors';

type App = ReturnType<typeof createApp>;

const SECRET = 'fixture-origin-secret-32-characters!!';
const EDGE = '130.176.1.1';
const ERROR_LEVEL = 50;
const INFO_LEVEL = 30;

const proxy = config.proxy as { trustHops: number; originSecret: string | undefined };
const original = { ...proxy };

// The supertest socket is the "nginx" hop, so a chain is simulated by the X-Forwarded-For header.
function appWith(trustHops: number, originSecret?: string): App {
  proxy.trustHops = trustHops;
  proxy.originSecret = originSecret;
  return createApp();
}

function hit(app: App, xff?: string, headers: Record<string, string> = {}) {
  const req = supertest(app).get('/api/v1/genres').set(headers);
  return xff === undefined ? req : req.set('X-Forwarded-For', xff);
}

async function hitN(app: App, n: number, xff: (i: number) => string): Promise<number[]> {
  const statuses: number[] = [];
  for (let i = 1; i <= n; i++) statuses.push((await hit(app, xff(i))).status);
  return statuses;
}

function post(app: App, path: string, xff: string, body: object) {
  return supertest(app)
    .post(path)
    .set('X-Forwarded-For', xff)
    .set('Authorization', 'Bearer valid-user-a')
    .send(body);
}

// Node joins repeated headers, which supertest cannot send, so this goes over a real socket.
async function rawGet(app: App, headers: Record<string, string[]>): Promise<number> {
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const { port } = server.address() as AddressInfo;
    return await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port, path: '/api/v1/genres', headers },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
  } finally {
    server.close();
  }
}

function logLines(): Record<string, unknown>[] {
  return captured.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
}

const withEvent = (event: string) => logLines().filter((l) => l.event === event);

const loginBody = { email: 'test@test.com', password: 'password123' };
const registerBody = { email: 'test@test.com', password: 'password123', displayName: 'Test' };

beforeEach(() => {
  vi.clearAllMocks();
  captured.lines.length = 0;
  vi.mocked(genreService.listGenreTree).mockResolvedValue([]);
  vi.mocked(authService.loginUser).mockRejectedValue(new UnauthorizedError('bad credentials'));
  vi.mocked(authService.registerUser).mockResolvedValue({
    user: { id: 'u1', email: 'test@test.com', displayName: 'Test', role: 'USER', avatarUrl: null },
    accessToken: 'at',
    refreshToken: 'rt',
    device: { set: null, expire: [] },
  });
});

afterEach(() => {
  Object.assign(proxy, original);
  vi.restoreAllMocks();
});

describe('hop count decides which address the limiters key on', () => {
  it('A4: hops 2 gives each viewer behind the same edge their own bucket', async () => {
    const app = appWith(2);
    const a = await hitN(app, 20, () => `198.51.100.1, ${EDGE}`);
    expect(a.every((s) => s === 200)).toBe(true);
    expect((await hit(app, `198.51.100.1, ${EDGE}`)).status).toBe(429);
    expect((await hit(app, `198.51.100.2, ${EDGE}`)).status).toBe(200);
  });

  it('A5: hops 2 ignores forged entries to the left of the viewer', async () => {
    const app = appWith(2);
    const statuses = await hitN(app, 21, (i) => `203.0.113.${i}, 198.51.100.1, ${EDGE}`);
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
  });

  it('A6: hops 2 counts failed logins per viewer', async () => {
    const app = appWith(2);
    for (let i = 0; i < 10; i++) {
      const res = await post(app, '/api/v1/auth/login', `198.51.100.1, ${EDGE}`, loginBody);
      expect(res.status).toBe(401);
    }
    const a = await post(app, '/api/v1/auth/login', `198.51.100.1, ${EDGE}`, loginBody);
    expect(a.status).toBe(429);
    const b = await post(app, '/api/v1/auth/login', `198.51.100.2, ${EDGE}`, loginBody);
    expect(b.status).toBe(401);
  });

  it('A6b: hops 2 counts signups per viewer', async () => {
    const app = appWith(2);
    for (let i = 0; i < 10; i++) {
      const res = await post(app, '/api/v1/auth/register', `198.51.100.1, ${EDGE}`, registerBody);
      expect(res.status).toBe(201);
    }
    const a = await post(app, '/api/v1/auth/register', `198.51.100.1, ${EDGE}`, registerBody);
    expect(a.status).toBe(429);
    const b = await post(app, '/api/v1/auth/register', `198.51.100.2, ${EDGE}`, registerBody);
    expect(b.status).toBe(201);
  });

  it('A7: hops 1 ignores forged entries and separates viewers', async () => {
    const app = appWith(1);
    const statuses = await hitN(app, 21, (i) => `203.0.113.${i}, 198.51.100.1`);
    expect(statuses[20]).toBe(429);
    expect((await hit(app, 'x, 198.51.100.2')).status).toBe(200);
  });

  it('A8: hops 0 ignores X-Forwarded-For entirely and logs no limiter validation error', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = appWith(0);
    const statuses = await hitN(app, 21, (i) => `203.0.113.${i}`);
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe('A9 origin secret', () => {
  const XFF = `198.51.100.1, ${EDGE}`;
  const withSecret = (value: string) => ({ 'X-Origin-Verify': value });

  it('refuses a request with no header, with the FORBIDDEN envelope', async () => {
    const res = await hit(appWith(2, SECRET), XFF);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('refuses a wrong value, a prefix, an extension and an empty value', async () => {
    const app = appWith(2, SECRET);
    for (const value of ['wrong', SECRET.slice(0, -1), `${SECRET}x`, '']) {
      const res = await hit(app, XFF, withSecret(value));
      expect(res.status, JSON.stringify(value)).toBe(403);
    }
  });

  it('accepts the right value', async () => {
    const res = await hit(appWith(2, SECRET), XFF, withSecret(SECRET));
    expect(res.status).toBe(200);
  });

  it('refuses the right value sent on two header lines', async () => {
    const app = appWith(2, SECRET);
    const status = await rawGet(app, {
      'x-origin-verify': [SECRET, SECRET],
      'x-forwarded-for': [XFF],
    });
    expect(status).toBe(403);
  });

  it('answers health without the header', async () => {
    const res = await supertest(appWith(2, SECRET)).get('/api/v1/health');
    expect(res.status).toBe(200);
  });

  it('spends no anonymous budget on refused requests', async () => {
    const app = appWith(2, SECRET);
    for (let i = 0; i < 25; i++) expect((await hit(app, XFF)).status).toBe(403);
    for (let i = 0; i < 20; i++) {
      expect((await hit(app, XFF, withSecret(SECRET))).status).toBe(200);
    }
    expect((await hit(app, XFF, withSecret(SECRET))).status).toBe(429);
  });
});

describe('A10 origin secret unset', () => {
  it('lets a request with no header through', async () => {
    const res = await hit(appWith(2), `198.51.100.1, ${EDGE}`);
    expect(res.status).toBe(200);
  });
});

describe('A11 the secret stays out of the logs', () => {
  const XFF = `198.51.100.1, ${EDGE}`;

  it('is in no line, for a refused and an accepted request', async () => {
    const app = appWith(2, SECRET);
    await hit(app, XFF, { 'X-Origin-Verify': 'WRONG_VALUE_marker' });
    await hit(app, XFF, { 'X-Origin-Verify': SECRET });

    const out = captured.lines.join('');
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain('WRONG_VALUE_marker');
    expect(withEvent('origin_secret_reject')).toHaveLength(1);
    expect(withEvent('origin_secret_reject')[0]).toMatchObject({ present: true });
  });
});

describe('A12 one proxy_chain line per app instance', () => {
  const XFF = `198.51.100.1, ${EDGE}`;

  it('writes one line with the chain facts, and none for the second request', async () => {
    const app = appWith(2);
    await hit(app, XFF);
    await hit(app, XFF);

    const lines = withEvent('proxy_chain');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: INFO_LEVEL,
      hops: 2,
      ip: '198.51.100.1',
      ips: ['198.51.100.1', EDGE],
      xff: XFF,
    });
  });

  it('is not used up by health, or by a request without X-Forwarded-For', async () => {
    const app = appWith(2);
    await supertest(app).get('/api/v1/health').set('X-Forwarded-For', XFF);
    await hit(app);
    expect(withEvent('proxy_chain')).toHaveLength(0);

    await hit(app, XFF);
    expect(withEvent('proxy_chain')).toHaveLength(1);
  });

  it('is not used up by a request the origin check refused', async () => {
    const app = appWith(2, SECRET);
    expect((await hit(app, XFF)).status).toBe(403);
    expect(withEvent('proxy_chain')).toHaveLength(0);

    expect((await hit(app, XFF, { 'X-Origin-Verify': SECRET })).status).toBe(200);
    expect(withEvent('proxy_chain')).toHaveLength(1);
  });

  it('starts over for a new app instance', async () => {
    await hit(appWith(2), XFF);
    await hit(appWith(2), XFF);
    expect(withEvent('proxy_chain')).toHaveLength(2);
  });
});

describe('A13 chain guard', () => {
  it('hops 2: one entry fails closed and is logged at error', async () => {
    const res = await hit(appWith(2), '198.51.100.1');
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('198.51.100.1');
    expect(withEvent('proxy_chain_short')).toEqual([
      expect.objectContaining({ level: ERROR_LEVEL, hops: 2, entries: 1 }),
    ]);
  });

  it('hops 2: no X-Forwarded-For fails closed', async () => {
    const res = await hit(appWith(2));
    expect(res.status).toBe(500);
    expect(withEvent('proxy_chain_short')[0]).toMatchObject({ hops: 2, entries: 0 });
  });

  it('hops 2: exactly two entries pass', async () => {
    expect((await hit(appWith(2), `198.51.100.1, ${EDGE}`)).status).toBe(200);
    expect(withEvent('proxy_chain_short')).toHaveLength(0);
  });

  it('hops 2: health answers with no X-Forwarded-For', async () => {
    const res = await supertest(appWith(2)).get('/api/v1/health');
    expect(res.status).toBe(200);
  });

  it('hops 1: no X-Forwarded-For fails closed, one entry passes', async () => {
    const app = appWith(1);
    expect((await hit(app)).status).toBe(500);
    expect((await hit(app, '198.51.100.1')).status).toBe(200);
  });

  it('counts entries, not commas or blanks', async () => {
    const app = appWith(1);
    expect((await hit(app, ' , ')).status).toBe(500);
    expect((await hit(app, '198.51.100.1,')).status).toBe(200);
  });

  it('hops 0: no X-Forwarded-For passes', async () => {
    expect((await hit(appWith(0))).status).toBe(200);
  });

  it('refuses before the limiters, so a failed chain spends no budget', async () => {
    const app = appWith(1);
    for (let i = 0; i < 25; i++) expect((await hit(app)).status).toBe(500);
    expect((await hit(app, '198.51.100.1')).status).toBe(200);
  });
});

describe('A14 IPv6 keys on the /56', () => {
  const v6 = (addr: string) => `${addr}, ${EDGE}`;

  it('a /64 rotation does not get fresh buckets', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = appWith(2);
    const statuses = await hitN(app, 21, (i) => v6(`2001:db8:1:2::${i}`));
    expect(statuses.slice(0, 20).every((s) => s === 200)).toBe(true);
    expect(statuses[20]).toBe(429);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('shares a bucket across the same /56 and separates a different one', async () => {
    const app = appWith(2);
    await hitN(app, 20, (i) => v6(`2001:db8:1:2::${i}`));
    // 2001:db8:1:0 to 2001:db8:1:ff are one /56.
    expect((await hit(app, v6('2001:db8:1:ff::1'))).status).toBe(429);
    expect((await hit(app, v6('2001:db8:1:100::1'))).status).toBe(200);
    expect((await hit(app, v6('2001:db8:1:200::1'))).status).toBe(200);
  });

  it('keys an IPv4-mapped address as its IPv4 address', async () => {
    const app = appWith(2);
    await hitN(app, 10, () => v6('::ffff:198.51.100.1'));
    await hitN(app, 10, () => v6('198.51.100.1'));
    expect((await hit(app, v6('198.51.100.1'))).status).toBe(429);
    expect((await hit(app, v6('::ffff:198.51.100.1'))).status).toBe(429);
    expect((await hit(app, v6('198.51.100.2'))).status).toBe(200);
  });

  it('puts every value that is not an IP address in one bucket', async () => {
    const app = appWith(2);
    const statuses = await hitN(app, 21, (i) => v6(`not-an-ip-${i}`));
    expect(statuses[20]).toBe(429);
  });

  it('a /64 rotation does not get fresh credential buckets', async () => {
    const app = appWith(2);
    for (let i = 1; i <= 10; i++) {
      const res = await post(app, '/api/v1/auth/login', v6(`2001:db8:1:2::${i}`), loginBody);
      expect(res.status).toBe(401);
    }
    const same56 = await post(app, '/api/v1/auth/login', v6('2001:db8:1:ff::1'), loginBody);
    expect(same56.status).toBe(429);
    const other56 = await post(app, '/api/v1/auth/login', v6('2001:db8:1:200::1'), loginBody);
    expect(other56.status).toBe(401);
  });

  it('a /64 rotation does not get fresh signup buckets', async () => {
    const app = appWith(2);
    for (let i = 1; i <= 10; i++) {
      const res = await post(app, '/api/v1/auth/register', v6(`2001:db8:1:2::${i}`), registerBody);
      expect(res.status).toBe(201);
    }
    const res = await post(app, '/api/v1/auth/register', v6('2001:db8:1:ff::1'), registerBody);
    expect(res.status).toBe(429);
  });
});
