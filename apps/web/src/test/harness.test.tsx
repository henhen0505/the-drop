import * as React from 'react';
import axios, { AxiosError, CanceledError, type AxiosInstance } from 'axios';
import { act } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FakeAuthServer, GRACE_MS } from './fake-auth-server';
import { installWebLocks } from './web-locks';
import { REFRESH_LOCK, setupSessionHarness, settle } from './tabs';

const CSRF = { 'X-CSRF-Token': '1' };

describe('loadTab', () => {
  const h = setupSessionHarness();

  it('gives each tab its own token store and axios clients, sharing React', async () => {
    const one = await h.openTab();
    const two = await h.openTab();

    expect(one.tokenStore).not.toBe(two.tokenStore);
    expect(one.api.apiClient).not.toBe(two.api.apiClient);
    expect(one.AuthProvider).not.toBe(two.AuthProvider);
    expect((await import('react')).useState).toBe(React.useState);

    const epochTwo = two.store.getSessionEpoch();
    one.store.beginSession('token-one', 'a');
    expect(one.store.getAccessToken()).toBe('token-one');
    expect(two.store.getAccessToken()).toBeNull();
    expect(two.store.getSessionEpoch()).toBe(epochTwo);
  });

  it('renders two providers side by side, each signed in on its own', async () => {
    const one = await h.openTab();
    const two = await h.openTab();
    one.render();
    two.render();
    await settle();
    expect(one.session()).toBe('anon');

    await act(() => one.auth().login('a@x.com', 'pw'));
    await settle();

    expect(one.session()).toBe('user:a');
    expect(two.session()).toBe('anon');
    await act(() => one.api.apiClient.get('/genres'));
    await act(() => two.api.apiClient.get('/genres'));
    expect(one.requests('/genres').map((r) => r.bearerSub)).toEqual(['a']);
    expect(two.requests('/genres').map((r) => r.bearerSub)).toEqual([null]);
  });

  it('routes every client a tab creates through the fake server', async () => {
    h.server.signInElsewhere('a');
    const tab = await h.openTab();
    tab.render();
    await settle();

    expect(tab.session()).toBe('user:a');
    expect(tab.requests('/auth/refresh')).toHaveLength(1);
    expect(tab.requests('/users/me')).toHaveLength(1);
    expect(h.server.log.every((r) => r.tab === tab.id)).toBe(true);
  });
});

describe('FakeAuthServer', () => {
  function client(server: FakeAuthServer, timeout?: number): AxiosInstance {
    return axios.create({ adapter: server.adapterFor(0), timeout });
  }
  const refresh = (c: AxiosInstance, headers: Record<string, string> = CSRF) =>
    c.post('/auth/refresh', undefined, { headers }).then(
      (r) => r.status,
      (e: AxiosError<{ error: { message: string; details?: unknown } }>) => e.response?.data.error,
    );

  it('answers refresh per the controller and the family rules', async () => {
    const server = new FakeAuthServer();
    const c = client(server);
    expect(await refresh(c)).toMatchObject({ message: 'Missing refresh token' });

    server.signInElsewhere('a');
    expect(await refresh(c, {})).toMatchObject({ message: 'Missing CSRF token' });

    const held = server.hold('/auth/refresh');
    const replay = refresh(c);
    await held.arrived;
    server.rotateElsewhere();
    held.release();
    expect(await replay).toEqual({
      code: 'UNAUTHORIZED',
      message: 'Refresh token already rotated',
      details: { reason: 'ROTATED_RECENTLY' },
    });
    expect(await refresh(c)).toBe(200);

    server.revokeAll('a');
    expect(await refresh(c)).toMatchObject({ message: 'Session ended' });
  });

  it('treats a ROTATED replay past the grace window as reuse and revokes every family', async () => {
    const server = new FakeAuthServer();
    const c = client(server);
    server.signInElsewhere('a');
    const held = server.hold('/auth/refresh');
    const replay = refresh(c);
    await held.arrived;
    server.rotateElsewhere();
    server.advance(GRACE_MS + 1);
    held.release();

    expect(await replay).toMatchObject({ message: 'Invalid refresh token' });
    expect(server.hasLiveSession('a')).toBe(false);
  });

  it('answers logout per requireAuth, then the family design', async () => {
    const server = new FakeAuthServer();
    const c = client(server);
    const login = await c.post<{ data: { accessToken: string } }>('/auth/login', {
      email: 'a@x.com',
      password: 'pw',
    });
    const bearer = { ...CSRF, Authorization: `Bearer ${login.data.data.accessToken}` };
    const logout = (headers: Record<string, string>) =>
      c.post('/auth/logout', undefined, { headers }).then(
        (r) => r.status,
        (e: AxiosError) => e.response?.status,
      );

    expect(await logout(CSRF)).toBe(401);
    expect(await logout(bearer)).toBe(204);
    expect(server.jar).toBeNull();
    expect(server.hasLiveSession('a')).toBe(false);

    // The access token outlives the logout; a cookie of another user is left alone.
    server.signInElsewhere('b');
    expect(await logout(bearer)).toBe(204);
    expect(server.jarUser()).toBe('b');
    expect(server.hasLiveSession('b')).toBe(true);
  });

  it('lets a hung request end only by its timeout or its signal', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const server = new FakeAuthServer();
      server.fault('/auth/refresh', 'hang', 2);

      const timedOut = client(server, 10_000)
        .post('/auth/refresh')
        .catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(server.log).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(await timedOut).toMatchObject({ code: AxiosError.ECONNABORTED });

      const controller = new AbortController();
      const aborted = client(server)
        .post('/auth/refresh', undefined, { signal: controller.signal })
        .catch((e: unknown) => e);
      controller.abort();
      expect(await aborted).toBeInstanceOf(CanceledError);
      expect(server.log.map((r) => r.status)).toEqual(['timeout', 'canceled']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Web Locks stub', () => {
  it('grants FIFO, is not re-entrant, and aborts a queued request', async () => {
    const locks = installWebLocks();
    try {
      const order: string[] = [];
      const release = await locks.acquire(REFRESH_LOCK);
      const first = navigator.locks.request(REFRESH_LOCK, async () => order.push('first'));
      const controller = new AbortController();
      const aborted = navigator.locks
        .request(REFRESH_LOCK, { signal: controller.signal }, async () => order.push('aborted'))
        .catch((e: unknown) => (e as DOMException).name);
      const second = navigator.locks.request(REFRESH_LOCK, async () => order.push('second'));
      controller.abort();
      expect(await aborted).toBe('AbortError');
      release();
      await Promise.all([first, second]);
      expect(order).toEqual(['first', 'second']);

      let nestedRan = false;
      let nestedRanWhileHeld: boolean | undefined;
      const outer = navigator.locks.request(REFRESH_LOCK, async () => {
        void navigator.locks.request(REFRESH_LOCK, async () => {
          nestedRan = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        nestedRanWhileHeld = nestedRan;
      });
      await outer;
      await vi.waitFor(() => expect(nestedRan).toBe(true));
      expect(nestedRanWhileHeld).toBe(false);
      expect(locks.waiting(REFRESH_LOCK)).toBe(0);
    } finally {
      locks.uninstall();
    }
  });
});
