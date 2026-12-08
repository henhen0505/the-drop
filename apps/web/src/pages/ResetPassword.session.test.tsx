import { fireEvent, waitFor } from '@testing-library/react';
import { Route, Routes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { ok, type FakeAuthServer } from '../test/fake-auth-server';
import { settle, setupSessionHarness } from '../test/tabs';

// ResetPassword against the real session provider and the fake auth server.

const NOTICE = 'Your password was changed. Log in with your new password.';

describe('ResetPassword with the real session', () => {
  const h = setupSessionHarness();

  // Like the real server: a reset revokes every refresh session of the token's owner.
  function resetRoute(server: FakeAuthServer, owner: string) {
    server.route('POST', '/auth/reset-password', 'public', () => {
      server.revokeAll(owner, 'PASSWORD_RESET');
      return ok({ message: 'Password reset successfully.' });
    });
  }

  async function openResetTab() {
    const tab = await h.openTab({ reset: () => import('./ResetPassword') });
    const ResetPassword = tab.modules.reset.default;
    tab.render(
      <Routes>
        <Route path="/reset-password" element={<ResetPassword />} />
        <Route path="/login" element={<tab.Login />} />
        <Route path="/" element={<p>home</p>} />
      </Routes>,
      { route: '/reset-password#token=tok-1' },
    );
    return tab;
  }

  type ResetTab = Awaited<ReturnType<typeof openResetTab>>;

  async function submit(tab: ResetTab) {
    fireEvent.change(tab.screen.getByLabelText('New password'), { target: { value: 'password1' } });
    fireEvent.change(tab.screen.getByLabelText('Confirm password'), {
      target: { value: 'password1' },
    });
    fireEvent.submit(tab.screen.getByRole('button', { name: /reset password/i }).closest('form')!);
    await settle(10);
  }

  // The session probe is an <output>, which is also role=status: take the notice paragraph.
  const notice = (tab: ResetTab) =>
    tab.screen.queryAllByRole('status').find((el: HTMLElement) => el.tagName === 'P')
      ?.textContent ?? null;

  it('a signed-in tab is logged out for real: /login, the notice, a 204 logout, no banner', async () => {
    h.server.signInElsewhere('a');
    resetRoute(h.server, 'a');
    const tab = await openResetTab();
    await settle();
    expect(tab.session()).toBe('user:a');

    await submit(tab);

    expect(tab.session()).toBe('anon');
    expect(tab.locations.at(-1)).toBe('/login');
    expect(notice(tab)).toBe(NOTICE);
    expect(tab.requests('/auth/logout').map((r) => r.status)).toEqual([204]);
    expect(tab.auth()).toMatchObject({
      logoutPending: false,
      logoutFailed: false,
      canSignIn: true,
    });
    expect(h.server.hasLiveSession('a')).toBe(false);
    expect(h.redirects).toEqual([]);
  });

  it('cannot submit while the session restore runs, then logs the restored tab out', async () => {
    h.server.signInElsewhere('a');
    resetRoute(h.server, 'a');
    const restore = h.server.hold('/users/me', 'GET');
    const tab = await openResetTab();
    await waitFor(() => expect(restore.isWaiting()).toBe(true));
    expect(tab.session()).toBe('loading');

    const button = tab.screen.getByRole('button', { name: /reset password/i });
    expect(button).toBeDisabled();
    await submit(tab);
    expect(h.server.requests('/auth/reset-password')).toEqual([]);

    restore.release();
    await settle(10);
    expect(tab.session()).toBe('user:a');
    expect(button).toBeEnabled();

    await submit(tab);

    expect(tab.session()).toBe('anon');
    expect(tab.locations.at(-1)).toBe('/login');
    expect(notice(tab)).toBe(NOTICE);
    expect(tab.requests('/auth/logout').map((r) => r.status)).toEqual([204]);
  });
});
