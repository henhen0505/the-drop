import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import MockAdapter from 'axios-mock-adapter';
import {
  api,
  apiClient,
  ApiRequestError,
  CSRF_HEADER,
  CSRF_HEADER_VALUE,
  refreshAccessToken,
  refreshClient,
} from './api';
import { clearTokens, getTokens, setTokens } from './token-store';

// jsdom's window.location.assign is non-configurable, so it can't be
// spied on directly with vi.spyOn -- replace the whole location object
// for the duration of each test instead.
const originalLocation = window.location;

function stubLocationAssign() {
  const assign = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...originalLocation, assign },
  });
  return assign;
}

function restoreLocation() {
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: originalLocation,
  });
}

describe('apiClient 401 refresh-and-retry', () => {
  let apiMock: MockAdapter;
  let refreshMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    refreshMock = new MockAdapter(refreshClient);
    clearTokens();
  });

  afterEach(() => {
    apiMock.restore();
    refreshMock.restore();
    restoreLocation();
    vi.restoreAllMocks();
  });

  it('retries the original request exactly once after a successful refresh', async () => {
    setTokens({ accessToken: 'expired-token' });

    let getCallCount = 0;
    apiMock.onGet('/users/me').reply(() => {
      getCallCount += 1;
      const { accessToken } = getTokens();
      if (accessToken !== 'fresh-token') {
        return [
          401,
          { error: { code: 'UNAUTHORIZED', message: 'Invalid or expired access token' } },
        ];
      }
      return [200, { data: { id: 'u1' } }];
    });

    refreshMock.onPost('/auth/refresh').reply(200, {
      data: { accessToken: 'fresh-token' },
    });

    const result = await api.get('/users/me');

    expect(result).toEqual({ id: 'u1' });
    expect(getCallCount).toBe(2); // original 401 + one retry
    expect(getTokens()).toEqual({ accessToken: 'fresh-token' });
  });

  it('redirects to /login and rejects once refresh also fails', async () => {
    setTokens({ accessToken: 'expired-token' });

    apiMock.onGet('/users/me').reply(401, {
      error: { code: 'UNAUTHORIZED', message: 'Invalid or expired access token' },
    });
    refreshMock.onPost('/auth/refresh').reply(401, {
      error: { code: 'UNAUTHORIZED', message: 'Refresh token expired' },
    });

    const assignSpy = stubLocationAssign();

    await expect(api.get('/users/me')).rejects.toBeInstanceOf(ApiRequestError);

    expect(assignSpy).toHaveBeenCalledWith('/login');
    expect(getTokens()).toEqual({ accessToken: null });
  });

  it('shares a single refresh call across concurrent 401s (no duplicate refresh requests)', async () => {
    setTokens({ accessToken: 'expired-token' });

    let refreshCallCount = 0;
    refreshMock.onPost('/auth/refresh').reply(() => {
      refreshCallCount += 1;
      return [200, { data: { accessToken: 'fresh-token' } }];
    });

    apiMock.onGet('/a').reply(() => {
      const { accessToken } = getTokens();
      return accessToken === 'fresh-token'
        ? [200, { data: 'a' }]
        : [401, { error: { code: 'UNAUTHORIZED', message: 'expired' } }];
    });
    apiMock.onGet('/b').reply(() => {
      const { accessToken } = getTokens();
      return accessToken === 'fresh-token'
        ? [200, { data: 'b' }]
        : [401, { error: { code: 'UNAUTHORIZED', message: 'expired' } }];
    });

    const [a, b] = await Promise.all([api.get('/a'), api.get('/b')]);

    expect(a).toBe('a');
    expect(b).toBe('b');
    expect(refreshCallCount).toBe(1);
  });

  it('does not retry a second time if the retried request 401s again', async () => {
    setTokens({ accessToken: 'expired-token' });

    let getCallCount = 0;
    apiMock.onGet('/users/me').reply(() => {
      getCallCount += 1;
      return [401, { error: { code: 'UNAUTHORIZED', message: 'still invalid' } }];
    });
    refreshMock.onPost('/auth/refresh').reply(200, {
      data: { accessToken: 'fresh-token' },
    });

    const assignSpy = stubLocationAssign();

    await expect(api.get('/users/me')).rejects.toBeInstanceOf(ApiRequestError);
    expect(getCallCount).toBe(2); // original + exactly one retry, no third attempt
    expect(assignSpy).not.toHaveBeenCalled();
  });

  function stubPathname(pathname: string) {
    const assign = vi.fn();
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, pathname, assign },
    });
    return assign;
  }

  it.each([
    '/auth/login',
    '/auth/register',
    '/auth/google',
    '/auth/forgot-password',
    '/auth/reset-password',
  ])(
    'does not refresh or redirect on a 401 from %s and rejects with the original error',
    async (path) => {
      apiMock.onPost(path).reply(401, {
        error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' },
      });
      refreshMock.onPost('/auth/refresh').reply(401, {
        error: { code: 'UNAUTHORIZED', message: 'Missing CSRF token' },
      });
      const assignSpy = stubPathname('/register');

      const err = await api.post(path, {}).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ApiRequestError);
      expect((err as ApiRequestError).message).toBe('Invalid email or password');
      expect((err as ApiRequestError).status).toBe(401);
      expect(refreshMock.history.post).toHaveLength(0);
      expect(assignSpy).not.toHaveBeenCalled();
    },
  );

  it('does not redirect to /login on a Google 401 from /register', async () => {
    apiMock.onPost('/auth/google').reply(401, {
      error: { code: 'UNAUTHORIZED', message: 'Invalid Google credential' },
    });
    refreshMock.onPost('/auth/refresh').reply(401, {
      error: { code: 'UNAUTHORIZED', message: 'Missing CSRF token' },
    });
    const assignSpy = stubPathname('/register');

    await api.post('/auth/google', {}).catch(() => {});

    expect(assignSpy).not.toHaveBeenCalled();
  });

  it('rejects the raw axios error unchanged when a credential 401 skips refresh', async () => {
    apiMock.onPost('/auth/login').reply(401, {
      error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' },
    });

    const err = await apiClient.post('/auth/login', {}).catch((e: unknown) => e);

    expect(err).toMatchObject({ isAxiosError: true, response: { status: 401 } });
    expect(refreshMock.history.post).toHaveLength(0);
  });

  it('skips refresh when the exempt path carries a query string', async () => {
    apiMock.onPost('/auth/login?next=%2Fhome').reply(401, {
      error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' },
    });

    await expect(api.post('/auth/login?next=%2Fhome', {})).rejects.toBeInstanceOf(ApiRequestError);
    expect(refreshMock.history.post).toHaveLength(0);
  });

  it('still refreshes once on a 401 from /auth/logout', async () => {
    setTokens({ accessToken: 'expired-token' });

    apiMock.onPost('/auth/logout').reply(() => {
      const { accessToken } = getTokens();
      return accessToken === 'fresh-token'
        ? [200, { data: { ok: true } }]
        : [401, { error: { code: 'UNAUTHORIZED', message: 'expired' } }];
    });
    refreshMock.onPost('/auth/refresh').reply(200, {
      data: { accessToken: 'fresh-token' },
    });

    await api.post('/auth/logout');

    expect(refreshMock.history.post).toHaveLength(1);
    expect(apiMock.history.post).toHaveLength(2);
  });

  it.each(['/auth/login/x', '/auth/google/link'])(
    'refreshes once on a 401 from %s (exact match, not prefix)',
    async (path) => {
      setTokens({ accessToken: 'expired-token' });
      apiMock
        .onPost(path)
        .reply(() =>
          getTokens().accessToken === 'fresh-token'
            ? [200, { data: { ok: true } }]
            : [401, { error: { code: 'UNAUTHORIZED', message: 'expired' } }],
        );
      refreshMock.onPost('/auth/refresh').reply(200, {
        data: { accessToken: 'fresh-token' },
      });

      await api.post(path, {});

      expect(refreshMock.history.post).toHaveLength(1);
    },
  );

  it("rejects a login 401 immediately while another request's refresh is in flight", async () => {
    setTokens({ accessToken: 'expired-token' });
    let releaseRefresh: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    refreshMock.onPost('/auth/refresh').reply(async () => {
      await gate;
      return [200, { data: { accessToken: 'fresh-token' } }];
    });
    apiMock
      .onGet('/users/me')
      .reply(() =>
        getTokens().accessToken === 'fresh-token'
          ? [200, { data: 'me' }]
          : [401, { error: { code: 'UNAUTHORIZED', message: 'expired' } }],
      );
    apiMock.onPost('/auth/login').reply(401, {
      error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' },
    });
    const assignSpy = stubPathname('/login-page');

    const me = api.get('/users/me');
    try {
      await vi.waitFor(() => expect(refreshMock.history.post).toHaveLength(1));

      const err = await api.post('/auth/login', {}).catch((e: unknown) => e);
      expect((err as ApiRequestError).message).toBe('Invalid email or password');
      expect(refreshMock.history.post).toHaveLength(1);
    } finally {
      // Open the gate even if an assertion above fails, so the shared refresh can't stay pending
      // into later tests.
      releaseRefresh();
    }

    await expect(me).resolves.toBe('me');
    expect(refreshMock.history.post).toHaveLength(1);
    expect(apiMock.history.post).toHaveLength(1);
    expect(assignSpy).not.toHaveBeenCalled();
  });
});

describe('refreshAccessToken', () => {
  let apiMock: MockAdapter;
  let refreshMock: MockAdapter;

  const rotatedRecently = {
    error: {
      code: 'UNAUTHORIZED',
      message: 'Refresh token already rotated',
      details: { reason: 'ROTATED_RECENTLY' },
    },
  };

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    refreshMock = new MockAdapter(refreshClient);
    clearTokens();
  });

  afterEach(() => {
    apiMock.restore();
    refreshMock.restore();
    restoreLocation();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends the X-CSRF-Token header with an empty token store', async () => {
    refreshMock.onPost('/auth/refresh').reply(200, { data: { accessToken: 'fresh-token' } });

    await refreshAccessToken();

    expect(refreshMock.history.post[0]!.headers?.[CSRF_HEADER]).toBe(CSRF_HEADER_VALUE);
    expect(getTokens()).toEqual({ accessToken: 'fresh-token' });
  });

  it('sends one refresh for a mount refresh and an interceptor 401 that overlap', async () => {
    setTokens({ accessToken: 'expired-token' });
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    refreshMock.onPost('/auth/refresh').reply(async () => {
      await gate;
      return [200, { data: { accessToken: 'fresh-token' } }];
    });
    apiMock
      .onGet('/users/me')
      .reply(() =>
        getTokens().accessToken === 'fresh-token'
          ? [200, { data: 'me' }]
          : [401, { error: { code: 'UNAUTHORIZED', message: 'expired' } }],
      );

    const mount = refreshAccessToken();
    const me = api.get('/users/me');
    try {
      await vi.waitFor(() => expect(apiMock.history.get).toHaveLength(1));
    } finally {
      release();
    }

    await Promise.all([mount, me]);
    expect(refreshMock.history.post).toHaveLength(1);
  });

  it('retries once on a ROTATED_RECENTLY 401 and then succeeds', async () => {
    let calls = 0;
    refreshMock.onPost('/auth/refresh').reply(() => {
      calls += 1;
      return calls === 1 ? [401, rotatedRecently] : [200, { data: { accessToken: 'fresh-token' } }];
    });

    await refreshAccessToken();

    expect(calls).toBe(2);
    expect(getTokens().accessToken).toBe('fresh-token');
  });

  it('does not loop when the retry also gets ROTATED_RECENTLY', async () => {
    refreshMock.onPost('/auth/refresh').reply(401, rotatedRecently);

    await expect(refreshAccessToken()).rejects.toMatchObject({ response: { status: 401 } });

    expect(refreshMock.history.post).toHaveLength(2);
  });

  it('does not retry other 401s', async () => {
    refreshMock.onPost('/auth/refresh').reply(401, {
      error: { code: 'UNAUTHORIZED', message: 'Invalid refresh token' },
    });

    await expect(refreshAccessToken()).rejects.toBeDefined();

    expect(refreshMock.history.post).toHaveLength(1);
  });

  it('does not retry a 401 whose details are not an object', async () => {
    refreshMock.onPost('/auth/refresh').reply(401, {
      error: { code: 'UNAUTHORIZED', message: 'x', details: 'ROTATED_RECENTLY' },
    });

    await expect(refreshAccessToken()).rejects.toBeDefined();

    expect(refreshMock.history.post).toHaveLength(1);
  });

  it('runs the POST inside the Web Lock when navigator.locks exists', async () => {
    const events: string[] = [];
    const request = vi.fn(async (_name: string, task: () => Promise<unknown>) => {
      events.push('lock acquired');
      const result = await task();
      events.push('lock released');
      return result;
    });
    vi.stubGlobal('navigator', { locks: { request } });
    refreshMock.onPost('/auth/refresh').reply(() => {
      events.push('post');
      return [200, { data: { accessToken: 'fresh-token' } }];
    });

    await refreshAccessToken();

    expect(request).toHaveBeenCalledWith('the-drop:refresh', expect.any(Function));
    expect(events).toEqual(['lock acquired', 'post', 'lock released']);
  });

  it('still works without navigator.locks', async () => {
    vi.stubGlobal('navigator', {});
    refreshMock.onPost('/auth/refresh').reply(200, { data: { accessToken: 'fresh-token' } });

    await refreshAccessToken();

    expect(getTokens().accessToken).toBe('fresh-token');
  });

  it('does not call refresh for a credential 401', async () => {
    apiMock.onPost('/auth/login').reply(401, {
      error: { code: 'INVALID_CREDENTIALS', message: 'Invalid email or password' },
    });

    await api.post('/auth/login', {}).catch(() => undefined);

    expect(refreshMock.history.post).toHaveLength(0);
  });
});

describe('api.cursor', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    clearTokens();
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
