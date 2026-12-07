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
vi.mock('../../src/modules/submissions/submission.service', () => ({
  createSubmission: vi.fn(),
  listMySubmissions: vi.fn(),
}));
vi.mock('../../src/modules/admin/admin-artist.service', () => ({
  listAdminArtists: vi.fn(),
  getAdminArtist: vi.fn(),
  createAdminArtist: vi.fn(),
  updateAdminArtist: vi.fn(),
  deleteAdminArtist: vi.fn(),
}));
vi.mock('../../src/modules/venues/venue.service', () => ({
  listVenues: vi.fn(),
  getVenue: vi.fn(),
}));
vi.mock('../../src/modules/users/current-role', () => ({ getCurrentRole: vi.fn() }));

import { createApp } from '../../src/app';
import * as authService from '../../src/modules/auth/auth.service';
import * as currentRole from '../../src/modules/users/current-role';
import * as submissionService from '../../src/modules/submissions/submission.service';
import * as artistService from '../../src/modules/admin/admin-artist.service';
import * as venueService from '../../src/modules/venues/venue.service';

const app = createApp();
const AUTH = 'Bearer valid-token';

function actingAs(role: 'USER' | 'ADMIN'): void {
  vi.mocked(currentRole.getCurrentRole).mockResolvedValue(role);
  vi.mocked(authService.verifyAccessToken).mockReturnValue({
    sub: '99999999-9999-4999-8999-999999999999',
    email: 'a@test.com',
    role,
  });
}

function expectNulRejection(res: supertest.Response, path: (string | number)[]): void {
  expect(res.status).toBe(400);
  expect(res.body.error.code).toBe('VALIDATION_ERROR');
  expect(res.body.error.details).toEqual([{ path, message: 'Null characters are not allowed' }]);
  expect(JSON.stringify(res.body)).not.toContain('\u0000');
  expect(JSON.stringify(res.body)).not.toContain('\\u0000');
}

describe('NUL in request strings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('register displayName: 400, service not called', async () => {
    const res = await supertest(app)
      .post('/api/v1/auth/register')
      .send({ email: 'a@b.co', password: 'password123', displayName: 'Ada\u0000' });
    expectNulRejection(res, ['body', 'displayName']);
    expect(authService.registerUser).not.toHaveBeenCalled();
  });

  it('submission title: 400, service not called', async () => {
    actingAs('USER');
    const res = await supertest(app)
      .post('/api/v1/submissions')
      .set('Authorization', AUTH)
      .send({ title: 'Rave\u0000', date: '2027-01-01' });
    expectNulRejection(res, ['body', 'title']);
    expect(submissionService.createSubmission).not.toHaveBeenCalled();
  });

  it('admin artist bio: 400, service not called', async () => {
    actingAs('ADMIN');
    const res = await supertest(app)
      .post('/api/v1/admin/artists')
      .set('Authorization', AUTH)
      .send({ name: 'DJ', bio: 'x\u0000y' });
    expectNulRejection(res, ['body', 'bio']);
    expect(artistService.createAdminArtist).not.toHaveBeenCalled();
  });

  it('nested array element: 400 with the index in the path', async () => {
    const res = await supertest(app)
      .post('/api/v1/auth/register')
      .send({ email: 'a@b.co', password: 'password123', extra: [{ k: 'v\u0000' }] });
    expectNulRejection(res, ['body', 'extra', 0, 'k']);
    expect(authService.registerUser).not.toHaveBeenCalled();
  });

  it('query string param: 400, service not called', async () => {
    const res = await supertest(app).get('/api/v1/venues?q=ab%00cd');
    expectNulRejection(res, ['query', 'q']);
    expect(venueService.listVenues).not.toHaveBeenCalled();
  });

  it('URL path param (%00): 400, service not called', async () => {
    const res = await supertest(app).get('/api/v1/venues/ab%00cd');
    expectNulRejection(res, ['params', 'idOrSlug']);
    expect(venueService.getVenue).not.toHaveBeenCalled();
  });

  it('clean input still reaches the service', async () => {
    vi.mocked(venueService.listVenues).mockResolvedValue({ data: [], nextCursor: null } as never);
    const res = await supertest(app).get('/api/v1/venues?q=abcd');
    expect(res.status).toBe(200);
    expect(venueService.listVenues).toHaveBeenCalledOnce();
  });

  it('unvalidated route: a NUL in the body is still a 400 via the app-level backstop', async () => {
    actingAs('USER');
    const res = await supertest(app)
      .post('/api/v1/notifications/read-all')
      .set('Authorization', AUTH)
      .send({ junk: 'a\u0000b' });
    expectNulRejection(res, ['body', 'junk']);
  });

  it('unvalidated route: a NUL in the query string is a 400', async () => {
    const res = await supertest(app).get('/api/v1/genres?x=a%00b');
    expectNulRejection(res, ['query', 'x']);
  });
});
