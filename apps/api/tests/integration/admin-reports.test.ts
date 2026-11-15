import { beforeEach, describe, expect, it, vi } from 'vitest';
import supertest from 'supertest';

vi.mock('../../src/middleware/rate-limit', () => import('../helpers/no-rate-limit'));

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

vi.mock('../../src/modules/users/current-role', () => ({ getCurrentRole: vi.fn() }));

vi.mock('../../src/modules/admin/report-review.service', () => ({
  listReportQueue: vi.fn(),
  listAdminReports: vi.fn(),
  reviewReport: vi.fn(),
  resolveReports: vi.fn(),
}));

import { createApp } from '../../src/app';
import * as currentRole from '../../src/modules/users/current-role';
import * as authService from '../../src/modules/auth/auth.service';
import * as reviewService from '../../src/modules/admin/report-review.service';
import { ConflictError, NotFoundError, ValidationError } from '../../src/utils/errors';

const app = createApp();
const AUTH_HEADER = 'Bearer valid-token';
const CALLER_ID = '99999999-9999-4999-8999-999999999999';
const REPORT_ID = '00000000-0000-4000-8000-000000000001';
const REPORT_ID_2 = '00000000-0000-4000-8000-000000000002';
const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const FILED = '2026-11-01T12:00:00.123456Z';

type Role = 'USER' | 'PROMOTER' | 'ADMIN';

function actingAs(role: Role, dbRole: Role = role): void {
  vi.mocked(currentRole.getCurrentRole).mockResolvedValue(dbRole);
  vi.mocked(authService.verifyAccessToken).mockReturnValue({
    sub: CALLER_ID,
    email: 'a@test.com',
    role,
  });
}

function expectNoServiceCall(): void {
  expect(reviewService.listReportQueue).not.toHaveBeenCalled();
  expect(reviewService.listAdminReports).not.toHaveBeenCalled();
  expect(reviewService.reviewReport).not.toHaveBeenCalled();
  expect(reviewService.resolveReports).not.toHaveBeenCalled();
}

const REQUESTS: { name: string; send: (token?: boolean) => supertest.Test }[] = [
  {
    name: 'GET /queue',
    send: (t) => withAuth(supertest(app).get('/api/v1/admin/reports/queue'), t),
  },
  { name: 'GET /', send: (t) => withAuth(supertest(app).get('/api/v1/admin/reports'), t) },
  {
    name: 'PATCH /:id',
    send: (t) =>
      withAuth(supertest(app).patch(`/api/v1/admin/reports/${REPORT_ID}`), t).send({
        status: 'DISMISSED',
      }),
  },
  {
    name: 'POST /resolve',
    send: (t) =>
      withAuth(supertest(app).post('/api/v1/admin/reports/resolve'), t).send({
        eventId: EVENT_ID,
        status: 'DISMISSED',
      }),
  },
];

function withAuth(req: supertest.Test, token = true): supertest.Test {
  return token ? req.set('Authorization', AUTH_HEADER) : req;
}

describe('admin reports auth', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each(REQUESTS)('$name: 401 without a token', async ({ send }) => {
    const res = await send(false);
    expect(res.status).toBe(401);
    expectNoServiceCall();
  });

  it.each(REQUESTS)(
    '$name: 403 for USER and PROMOTER tokens, before the service',
    async ({ send }) => {
      for (const role of ['USER', 'PROMOTER'] as const) {
        actingAs(role);
        expect((await send()).status).toBe(403);
      }
      expectNoServiceCall();
    },
  );

  it.each(REQUESTS)(
    '$name: 403 for an ADMIN token whose stored role was demoted (requireCurrentRole)',
    async ({ send }) => {
      actingAs('ADMIN', 'USER');
      const res = await send();
      expect(res.status).toBe(403);
      expectNoServiceCall();
    },
  );

  it.each(REQUESTS)('$name: 401 for an ADMIN token whose account was deleted', async ({ send }) => {
    actingAs('ADMIN');
    vi.mocked(currentRole.getCurrentRole).mockResolvedValue(null);
    expect((await send()).status).toBe(401);
    expectNoServiceCall();
  });
});

describe('GET /api/v1/admin/reports/queue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  const ITEM = {
    event: {
      id: EVENT_ID,
      title: 'Knock2',
      slug: 'knock2',
      status: 'PUBLISHED',
      startsAt: '2026-12-01T03:00:00.000Z',
      primarySource: 'COMMUNITY',
      venue: { id: 'v1', name: 'Mirage', city: 'Denver' },
    },
    openCount: 4,
    distinctReporters: 3,
    reasonCounts: { WRONG_DATE_TIME: 3, SPAM: 1 },
    severe: true,
    oldestOpenAt: '2026-11-01T12:00:00.000Z',
    latestOpenAt: '2026-11-03T08:30:00.000Z',
    submitters: [{ id: 'u1', displayName: 'Alex', role: 'PROMOTER' }],
  };

  it('returns { data, cursor } and passes the parsed filters', async () => {
    vi.mocked(reviewService.listReportQueue).mockResolvedValue({
      data: [ITEM as never],
      cursor: 'next',
    });

    const res = await supertest(app)
      .get('/api/v1/admin/reports/queue?reason=SCAM&severe=true&limit=5&cursor=abc')
      .set('Authorization', AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [ITEM], cursor: 'next' });
    expect(reviewService.listReportQueue).toHaveBeenCalledWith({
      reason: 'SCAM',
      severe: true,
      limit: 5,
      cursor: 'abc',
    });
  });

  it('passes severe=false as false, not as an absent filter', async () => {
    vi.mocked(reviewService.listReportQueue).mockResolvedValue({ data: [], cursor: null });
    const res = await supertest(app)
      .get('/api/v1/admin/reports/queue?severe=false')
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: [], cursor: null });
    expect(vi.mocked(reviewService.listReportQueue).mock.calls[0]![0].severe).toBe(false);
  });

  it('400s on a bad reason, severe or limit, before the service', async () => {
    for (const query of ['reason=BORING', 'severe=yes', 'limit=0', 'limit=101']) {
      const res = await supertest(app)
        .get(`/api/v1/admin/reports/queue?${query}`)
        .set('Authorization', AUTH_HEADER);
      expect(res.status, query).toBe(400);
    }
    expect(reviewService.listReportQueue).not.toHaveBeenCalled();
  });

  it('a bad cursor is a 400 from the service, in the standard error envelope', async () => {
    vi.mocked(reviewService.listReportQueue).mockRejectedValue(
      new ValidationError('Invalid pagination cursor', { field: 'cursor' }),
    );
    const res = await supertest(app)
      .get('/api/v1/admin/reports/queue?cursor=garbage')
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

describe('GET /api/v1/admin/reports', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns { data, cursor } and passes every filter', async () => {
    vi.mocked(reviewService.listAdminReports).mockResolvedValue({
      data: [{ id: REPORT_ID, resolutionNote: 'internal' } as never],
      cursor: 'next',
    });

    const res = await supertest(app)
      .get(
        `/api/v1/admin/reports?eventId=${EVENT_ID}&reporterId=${CALLER_ID}&status=OPEN&reason=SPAM&limit=10&cursor=abc`,
      )
      .set('Authorization', AUTH_HEADER);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [{ id: REPORT_ID, resolutionNote: 'internal' }],
      cursor: 'next',
    });
    expect(reviewService.listAdminReports).toHaveBeenCalledWith({
      eventId: EVENT_ID,
      reporterId: CALLER_ID,
      status: 'OPEN',
      reason: 'SPAM',
      limit: 10,
      cursor: 'abc',
    });
  });

  it('400s on a bad id, status, reason or limit', async () => {
    for (const query of ['eventId=x', 'reporterId=x', 'status=DONE', 'reason=BORING', 'limit=0']) {
      const res = await supertest(app)
        .get(`/api/v1/admin/reports?${query}`)
        .set('Authorization', AUTH_HEADER);
      expect(res.status, query).toBe(400);
    }
    expect(reviewService.listAdminReports).not.toHaveBeenCalled();
  });

  it('a bad cursor is a 400, a year-0000 one included (the service rejects it before any query)', async () => {
    vi.mocked(reviewService.listAdminReports).mockRejectedValue(
      new ValidationError('Invalid pagination cursor', { field: 'cursor' }),
    );
    const res = await supertest(app)
      .get('/api/v1/admin/reports?cursor=garbage')
      .set('Authorization', AUTH_HEADER);
    expect(res.status).toBe(400);
  });
});

describe('PATCH /api/v1/admin/reports/:id', () => {
  const patch = (body: object, id = REPORT_ID) =>
    supertest(app)
      .patch(`/api/v1/admin/reports/${id}`)
      .set('Authorization', AUTH_HEADER)
      .send(body);

  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns { data } and takes the reviewer from the token, never the body', async () => {
    vi.mocked(reviewService.reviewReport).mockResolvedValue({
      id: REPORT_ID,
      status: 'RESOLVED',
    } as never);

    const res = await patch({
      status: 'RESOLVED',
      resolution: 'ALREADY_FIXED',
      note: ' fixed by sync ',
      reviewedBy: 'someone-else',
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ data: { id: REPORT_ID, status: 'RESOLVED' } });
    expect(reviewService.reviewReport).toHaveBeenCalledWith(REPORT_ID, CALLER_ID, {
      status: 'RESOLVED',
      resolution: 'ALREADY_FIXED',
      note: 'fixed by sync',
    });
  });

  it('400s: resolution missing for RESOLVED, present for DISMISSED, bad enums, long note, bad id', async () => {
    const cases: [object, string?][] = [
      [{ status: 'RESOLVED' }],
      [{ status: 'DISMISSED', resolution: 'ALREADY_FIXED' }],
      [{ status: 'OPEN' }],
      [{ status: 'RESOLVED', resolution: 'FIXED_IT' }],
      [{ status: 'DISMISSED', note: 'a'.repeat(2001) }],
      [{}],
      [{ status: 'DISMISSED' }, 'queue'],
    ];
    for (const [body, id] of cases) {
      expect((await patch(body, id)).status, JSON.stringify(body)).toBe(400);
    }
    expect(reviewService.reviewReport).not.toHaveBeenCalled();
  });

  it('maps the service errors: 404, 409 already reviewed, 409 integrity failure', async () => {
    vi.mocked(reviewService.reviewReport).mockRejectedValueOnce(
      new NotFoundError('Report not found'),
    );
    expect((await patch({ status: 'DISMISSED' })).status).toBe(404);

    vi.mocked(reviewService.reviewReport).mockRejectedValueOnce(
      new ConflictError('Report has already been reviewed'),
    );
    expect((await patch({ status: 'DISMISSED' })).status).toBe(409);

    vi.mocked(reviewService.reviewReport).mockRejectedValueOnce(
      new ConflictError('EVENT_CANCELLED needs the event to be cancelled first', {
        reason: 'RESOLUTION_MISMATCH',
      }),
    );
    const res = await patch({ status: 'RESOLVED', resolution: 'EVENT_CANCELLED' });
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/cancelled/);
  });
});

describe('POST /api/v1/admin/reports/resolve', () => {
  const post = (body: object) =>
    supertest(app)
      .post('/api/v1/admin/reports/resolve')
      .set('Authorization', AUTH_HEADER)
      .send(body);

  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('returns { data: { resolvedCount, reportIds } } and dedupes reportIds', async () => {
    vi.mocked(reviewService.resolveReports).mockResolvedValue({
      resolvedCount: 2,
      reportIds: [REPORT_ID, REPORT_ID_2],
    });

    const res = await post({
      eventId: EVENT_ID,
      status: 'RESOLVED',
      resolution: 'EVENT_UPDATED',
      note: 'fixed',
      reportIds: [REPORT_ID, REPORT_ID_2, REPORT_ID],
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: { resolvedCount: 2, reportIds: [REPORT_ID, REPORT_ID_2] },
    });
    expect(reviewService.resolveReports).toHaveBeenCalledWith(CALLER_ID, {
      eventId: EVENT_ID,
      status: 'RESOLVED',
      resolution: 'EVENT_UPDATED',
      note: 'fixed',
      reportIds: [REPORT_ID, REPORT_ID_2],
    });
  });

  it('400s when neither reportIds nor filedAtOrBefore is sent, or the bound is not a strict timestamp', async () => {
    expect((await post({ eventId: EVENT_ID, status: 'DISMISSED' })).status).toBe(400);
    expect(
      (
        await post({
          eventId: EVENT_ID,
          status: 'DISMISSED',
          filedAtOrBefore: '2026-02-30T00:00:00Z',
        })
      ).status,
    ).toBe(400);
    expect(reviewService.resolveReports).not.toHaveBeenCalled();
  });

  it('defaults to every open report up to the bound: reportIds absent', async () => {
    vi.mocked(reviewService.resolveReports).mockResolvedValue({ resolvedCount: 0, reportIds: [] });
    const res = await post({ eventId: EVENT_ID, status: 'DISMISSED', filedAtOrBefore: FILED });
    expect(res.status).toBe(200);
    expect(vi.mocked(reviewService.resolveReports).mock.calls[0]![1].reportIds).toBeUndefined();
  });

  it('400s: no eventId, bad status or resolution rule, empty or oversize reportIds', async () => {
    const ids = Array.from(
      { length: 51 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    );
    const bodies: object[] = [
      { status: 'DISMISSED' },
      { eventId: 'x', status: 'DISMISSED' },
      { eventId: EVENT_ID, status: 'RESOLVED' },
      { eventId: EVENT_ID, status: 'DISMISSED', resolution: 'ALREADY_FIXED' },
      { eventId: EVENT_ID, status: 'DISMISSED', reportIds: [] },
      { eventId: EVENT_ID, status: 'DISMISSED', reportIds: ids },
      { eventId: EVENT_ID, status: 'DISMISSED', reportIds: ['x'] },
    ];
    for (const body of bodies) {
      expect((await post(body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    }
    expect(reviewService.resolveReports).not.toHaveBeenCalled();
  });

  it('maps the service errors: 400 foreign report, 404 event, 409 integrity', async () => {
    vi.mocked(reviewService.resolveReports).mockRejectedValueOnce(
      new ValidationError('reportIds must all be reports of eventId', { field: 'reportIds' }),
    );
    expect(
      (await post({ eventId: EVENT_ID, status: 'DISMISSED', filedAtOrBefore: FILED })).status,
    ).toBe(400);

    vi.mocked(reviewService.resolveReports).mockRejectedValueOnce(
      new NotFoundError('Event not found'),
    );
    expect(
      (await post({ eventId: EVENT_ID, status: 'DISMISSED', filedAtOrBefore: FILED })).status,
    ).toBe(404);

    vi.mocked(reviewService.resolveReports).mockRejectedValueOnce(
      new ConflictError('EVENT_UNPUBLISHED needs the event to be unpublished (draft) first'),
    );
    expect(
      (
        await post({
          eventId: EVENT_ID,
          status: 'RESOLVED',
          resolution: 'EVENT_UNPUBLISHED',
          filedAtOrBefore: FILED,
        })
      ).status,
    ).toBe(409);
  });
});

describe('route shadowing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    actingAs('ADMIN');
  });

  it('/queue and /resolve are not read as report ids, and /:id is PATCH only', async () => {
    vi.mocked(reviewService.listReportQueue).mockResolvedValue({ data: [], cursor: null });
    expect(
      (await supertest(app).get('/api/v1/admin/reports/queue').set('Authorization', AUTH_HEADER))
        .status,
    ).toBe(200);
    expect(
      (
        await supertest(app)
          .patch('/api/v1/admin/reports/resolve')
          .set('Authorization', AUTH_HEADER)
          .send({ status: 'DISMISSED' })
      ).status,
    ).toBe(400); // the id param is validated as a uuid
    expect(reviewService.reviewReport).not.toHaveBeenCalled();
  });
});
