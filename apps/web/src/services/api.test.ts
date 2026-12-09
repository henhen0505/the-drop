import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import { AxiosError, CanceledError } from 'axios';
import MockAdapter from 'axios-mock-adapter';
import * as apiModule from './api';
import {
  api,
  apiClient,
  ApiRequestError,
  StaleSessionError,
  type RefreshFailureClass,
} from './api';
import { errorBody, httpError, ok, requestConfig, type Hold } from '../test/fake-auth-server';
import { REFRESH_LOCK, setupSessionHarness, type Tab } from '../test/tabs';

const h = setupSessionHarness();

/** Signs in through the API and starts the session in the tab's store, as the auth provider does. */
async function session(tab: Tab, userId = 'a'): Promise<string> {
  const response = await tab.api.apiClient.post<{ data: { accessToken: string } }>('/auth/login', {
    email: `${userId}@x.com`,
    password: 'pw',
  });
  const token = response.data.data.accessToken;
  tab.store.beginSession(token, userId);
  return token;
}

async function arrival(hold: Hold): Promise<void> {
  await waitFor(() => expect(hold.isWaiting(), 'the held request was never sent').toBe(true));
}

const statuses = (tab: Tab, path: string) => tab.requests(path).map((r) => r.status);

describe('apiClient 401 refresh-and-retry', () => {
  it('retries the original request once, with the refreshed token', async () => {
    const tab = await h.openTab();
    const first = await session(tab);
    h.server.expireAccessTokens();

    const me = await tab.api.api.get<{ id: string }>('/users/me');

    expect(me.id).toBe('a');
    expect(statuses(tab, '/users/me')).toEqual([401, 200]);
    const refreshed = tab.store.getAccessToken();
    expect(refreshed).not.toBe(first);
    expect(h.server.ownerOf(refreshed!)).toBe('a');
    expect(tab.requests('/users/me')[1]!.bearer).toBe(refreshed);
  });

  it('ends the session and redirects to /login on a definitive refresh 401', async () => {
    const tab = await h.openTab();
    await session(tab);
    h.server.expireAccessTokens();
    h.server.revokeAll('a');

    await expect(tab.api.api.get('/users/me')).rejects.toBeInstanceOf(tab.api.ApiRequestError);

    expect(statuses(tab, '/auth/refresh')).toEqual([401]);
    expect(h.redirects).toEqual(['/login']);
    expect(tab.store.getAccessToken()).toBeNull();
  });

  it('shares one refresh between concurrent 401s', async () => {
    const tab = await h.openTab();
    await session(tab);
    h.server.expireAccessTokens();

    await Promise.all([
      tab.api.api.get('/users/me'),
      tab.api.api.get('/users/me/genre-preferences'),
    ]);

    expect(tab.requests('/auth/refresh')).toHaveLength(1);
  });

  it('does not retry a second time if the retried request 401s again', async () => {
    const tab = await h.openTab();
    await session(tab);
    h.server.fault('/users/me', 401, 2);

    await expect(tab.api.api.get('/users/me')).rejects.toBeInstanceOf(tab.api.ApiRequestError);

    expect(statuses(tab, '/users/me')).toEqual([401, 401]);
    expect(tab.requests('/auth/refresh')).toHaveLength(1);
    expect(h.redirects).toEqual([]);
  });

  it.each([
    '/auth/login',
    '/auth/register',
    '/auth/google',
    '/auth/forgot-password',
    '/auth/reset-password',
    '/auth/device-enrolment',
  ])('rejects a 401 from %s with the original error, without refreshing', async (path) => {
    const tab = await h.openTab();
    await session(tab);
    h.server.fault(path, { status: 401, body: errorBody(401, 'Invalid email or password') });

    const error = await tab.api.api.post(path, {}).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(tab.api.ApiRequestError);
    expect(error).toMatchObject({ status: 401, message: 'Invalid email or password' });
    expect(tab.requests('/auth/refresh')).toEqual([]);
    expect(h.redirects).toEqual([]);
  });

  it('rejects the raw axios error unchanged when a credential 401 skips refresh', async () => {
    const tab = await h.openTab();
    await session(tab);
    h.server.fault('/auth/login', 401);

    const error = await tab.api.apiClient.post('/auth/login', {}).catch((e: unknown) => e);

    expect(error).toMatchObject({ isAxiosError: true, response: { status: 401 } });
    expect(tab.requests('/auth/refresh')).toEqual([]);
  });

  it('skips refresh when the exempt path carries a query string', async () => {
    const tab = await h.openTab();
    await session(tab);
    h.server.fault('/auth/login', 401);

    await expect(tab.api.api.post('/auth/login?next=%2Fhome', {})).rejects.toBeInstanceOf(
      tab.api.ApiRequestError,
    );
    expect(tab.requests('/auth/refresh')).toEqual([]);
  });

  it.each(['/auth/login/x', '/auth/google/link', '/auth/sign-in-codes'])(
    'refreshes once on a 401 from %s (exact match, not prefix)',
    async (path) => {
      const tab = await h.openTab();
      await session(tab);
      h.server.route('POST', path, 'required', () => ok({ ok: true }));
      h.server.expireAccessTokens();

      await tab.api.api.post(path, {});

      expect(statuses(tab, path)).toEqual([401, 200]);
      expect(tab.requests('/auth/refresh')).toHaveLength(1);
    },
  );

  it("rejects a login 401 at once while another request's refresh is in flight", async () => {
    const tab = await h.openTab();
    await session(tab);
    h.server.expireAccessTokens();
    const refresh = h.server.hold('/auth/refresh');
    const me = tab.api.api.get<{ id: string }>('/users/me');
    try {
      await arrival(refresh);
      const error = await tab.api.api
        .post('/auth/login', { email: 'a@x.com', password: 'wrong' })
        .catch((e: unknown) => e);
      expect(error).toMatchObject({ message: 'Invalid email or password' });
      expect(refresh.isWaiting()).toBe(true);
    } finally {
      // Release even if an assertion failed, so the held refresh can't leak into later tests.
      refresh.release();
    }

    await expect(me).resolves.toMatchObject({ id: 'a' });
    expect(tab.requests('/auth/refresh')).toHaveLength(1);
    expect(h.redirects).toEqual([]);
  });
});

describe('fetchFreshAccessToken', () => {
  async function cookieTab(): Promise<Tab> {
    h.server.signInElsewhere('a');
    return h.openTab();
  }
  const fresh = (tab: Tab) => tab.api.fetchFreshAccessToken(tab.store.getSessionEpoch());

  it('returns a fresh token, sent with the CSRF header, without storing it', async () => {
    const tab = await cookieTab();

    const token = await fresh(tab);

    expect(h.server.ownerOf(token)).toBe('a');
    expect(tab.requests('/auth/refresh').map((r) => r.csrf)).toEqual([true]);
    expect(tab.store.getAccessToken()).toBeNull();
  });

  it('shares one request between callers in the same epoch', async () => {
    const tab = await cookieTab();
    const refresh = h.server.hold('/auth/refresh');
    const both = Promise.all([fresh(tab), fresh(tab)]);
    await arrival(refresh);
    refresh.release();

    const [one, two] = await both;
    expect(one).toBe(two);
    expect(tab.requests('/auth/refresh')).toHaveLength(1);
  });

  it('retries once on ROTATED_RECENTLY and then succeeds', async () => {
    const tab = await cookieTab();
    const refresh = h.server.hold('/auth/refresh');
    const token = fresh(tab);
    await arrival(refresh);
    h.server.rotateElsewhere();
    refresh.release();

    expect(h.server.ownerOf(await token)).toBe('a');
    expect(statuses(tab, '/auth/refresh')).toEqual([401, 200]);
  });

  it('does not loop when the retry also gets ROTATED_RECENTLY', async () => {
    const tab = await cookieTab();
    const holds = [h.server.hold('/auth/refresh'), h.server.hold('/auth/refresh')];
    const token = fresh(tab).catch((e: unknown) => e);
    for (const hold of holds) {
      await arrival(hold);
      h.server.rotateElsewhere();
      hold.release();
    }

    expect(await token).toMatchObject({ response: { status: 401 } });
    expect(statuses(tab, '/auth/refresh')).toEqual([401, 401]);
  });

  it('does not retry other 401s', async () => {
    const tab = await cookieTab();
    h.server.revokeAll('a');

    await expect(fresh(tab)).rejects.toMatchObject({ response: { status: 401 } });
    expect(tab.requests('/auth/refresh')).toHaveLength(1);
  });

  it('does not retry a 401 whose details are not an object', async () => {
    const tab = await cookieTab();
    h.server.fault('/auth/refresh', {
      status: 401,
      body: errorBody(401, 'x', 'ROTATED_RECENTLY'),
    });

    await expect(fresh(tab)).rejects.toBeDefined();
    expect(tab.requests('/auth/refresh')).toHaveLength(1);
  });

  it('sends the refresh while holding the cross-tab lock', async () => {
    const tab = await cookieTab();
    const request = vi.spyOn(navigator.locks, 'request');
    const refresh = h.server.hold('/auth/refresh');
    const token = fresh(tab);
    await arrival(refresh);
    let outsideGranted = false;
    const outside = h.locks.acquire(REFRESH_LOCK).then((release) => {
      outsideGranted = true;
      release();
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(outsideGranted).toBe(false);

    refresh.release();
    await token;
    await outside;
    expect(request.mock.calls[0]![0]).toBe(REFRESH_LOCK);
  });

  it('still works without navigator.locks', async () => {
    const tab = await cookieTab();
    h.locks.uninstall();

    expect(h.server.ownerOf(await fresh(tab))).toBe('a');
  });
});

describe('S22: classifyRefreshFailure (plan I5, plan check A4)', () => {
  const { classifyRefreshFailure } = apiModule;
  const config = requestConfig('/auth/refresh');
  const refresh401 = (message: string, details?: unknown) =>
    httpError(config, 401, errorBody(401, message, details));
  const status = (code: number, details?: unknown) =>
    httpError(config, code, errorBody(code, 'x', details));

  const cases: [string, RefreshFailureClass, unknown][] = [
    ['a StaleSessionError', 'stale', new StaleSessionError()],
    [
      'a 401 with details.reason ROTATED_RECENTLY',
      'grace',
      refresh401('Refresh token already rotated', { reason: 'ROTATED_RECENTLY' }),
    ],
    ['a 401 Session ended', 'definitive', refresh401('Session ended')],
    ['a 401 Invalid refresh token', 'definitive', refresh401('Invalid refresh token')],
    ['a 401 Refresh token expired', 'definitive', refresh401('Refresh token expired')],
    ['a 401 Missing refresh token', 'definitive', refresh401('Missing refresh token')],
    // A4: only logout's outcome treats this one as unconfirmed; the classifier keeps the rule.
    ['a 401 Missing CSRF token', 'definitive', refresh401('Missing CSRF token')],
    ['a 401 with a message the client has never seen', 'definitive', refresh401('Something new')],
    ['a 401 whose details are a string', 'definitive', refresh401('x', 'ROTATED_RECENTLY')],
    ['a 401 whose details.reason is another value', 'definitive', refresh401('x', { reason: 'X' })],
    ['a 401 with no body', 'definitive', httpError(config, 401, '')],
    [
      'no response',
      'transient',
      new AxiosError('Network Error', AxiosError.ERR_NETWORK, config, {}),
    ],
    [
      'an axios timeout',
      'transient',
      new AxiosError('timeout of 10000ms exceeded', AxiosError.ECONNABORTED, config, {}),
    ],
    ['a CanceledError', 'transient', new CanceledError(undefined, config, {})],
    ['a lock-wait AbortError', 'transient', new DOMException('aborted', 'AbortError')],
    ['a 403', 'transient', status(403)],
    ['a 403 carrying ROTATED_RECENTLY', 'transient', status(403, { reason: 'ROTATED_RECENTLY' })],
    ['a 429', 'transient', status(429)],
    ['a 400', 'transient', status(400)],
    ['a 404', 'transient', status(404)],
    ['a 500', 'transient', status(500)],
    ['a 503', 'transient', status(503)],
    ['a plain Error', 'transient', new Error('boom')],
    ['a thrown string', 'transient', 'boom'],
    ['undefined', 'transient', undefined],
  ];

  it.each(cases)('%s is %s', (_label, expected, error) => {
    expect(classifyRefreshFailure(error)).toBe(expected);
  });
});

describe('S23 (A10): the grace retry is covered by the stale check', () => {
  it('a retry that fails after the session changed is stale, not a sign-out', async () => {
    const tab = await h.openTab();
    await session(tab);
    h.server.expireAccessTokens();
    const first = h.server.hold('/auth/refresh');
    const retry = h.server.hold('/auth/refresh');
    const request = tab.api.apiClient.get('/notifications').catch((e: unknown) => e);

    await arrival(first);
    h.server.rotateElsewhere();
    first.release();
    await arrival(retry);
    tab.store.endLocalSession();
    h.server.revokeAll('a');
    retry.release();

    expect(await request).toBeInstanceOf(tab.api.StaleSessionError);
    expect(statuses(tab, '/auth/refresh')).toEqual([401, 401]);
    expect(h.redirects).toEqual([]);
  });
});

describe('api.cursor', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
  });

  afterEach(() => {
    apiMock.restore();
  });

  it('returns the { data, cursor } body directly, unlike api.get which unwraps one level', async () => {
    apiMock.onGet('/events').reply(200, { data: [{ id: 'e1' }], cursor: 'next-cursor' });

    const result = await api.cursor('/events');

    expect(result).toEqual({ data: [{ id: 'e1' }], cursor: 'next-cursor' });
  });

  it('throws ApiRequestError on the { error: {...} } failure envelope', async () => {
    apiMock.onGet('/events').reply(400, {
      error: { code: 'VALIDATION_ERROR', message: 'bad cursor' },
    });

    await expect(api.cursor('/events')).rejects.toBeInstanceOf(ApiRequestError);
  });
});
