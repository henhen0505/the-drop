import { act, fireEvent, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GRACE_MS, type FakeAuthServer, type Hold, type LogEntry } from '../test/fake-auth-server';
import {
  SIGNOUT_MARKER,
  elapse,
  settle,
  setupSessionHarness,
  startFakeClock,
  type Tab,
} from '../test/tabs';

// BFD-7 logout scenarios (architecture/bfd7-session-model-plan.md §6 as amended by
// bfd7-plan-check-2026-12-07.md). The fake server decides every answer; nothing here mocks a
// response the real API couldn't give.

const AUTH_REQUEST_TIMEOUT_MS = 10_000;
const FAILED_COPY =
  "We couldn't confirm sign-out with the server, so you may still be signed in on this device.";

const h = setupSessionHarness();

async function signedInTab(userId = 'a'): Promise<Tab> {
  const tab = await h.openTab();
  tab.render(<tab.Header />);
  await settle();
  await act(() => tab.auth().login(`${userId}@x.com`, 'pw'));
  await settle();
  expect(tab.session()).toBe(`user:${userId}`);
  return tab;
}

async function clickLogOut(tab: Tab): Promise<void> {
  fireEvent.click(tab.screen.getByRole('button', { name: 'Log out' }));
  await settle();
}

async function arrival(hold: Hold): Promise<void> {
  await waitFor(() => expect(hold.isWaiting(), 'the held request was never sent').toBe(true));
}

/** The bearer the tab's next public request carries: what its token store holds. */
async function nextBearer(tab: Tab): Promise<string | null> {
  await act(() => tab.api.apiClient.get('/genres'));
  return tab.requests('/genres').at(-1)!.bearer;
}

const since = (mark: number, path?: string): LogEntry[] =>
  h.server.log.slice(mark).filter((r) => path === undefined || r.path === path);

const outcomes = (entries: LogEntry[]) => entries.map((r) => [r.path, r.status]);

describe('Retry after a failed logout', () => {
  it('S1: revokes the session and leaves no token in the signed-out tab', async () => {
    const tab = await signedInTab();
    h.server.fault('/auth/logout', 'network');
    await clickLogOut(tab);
    const alert = tab.screen.getByRole('alert');
    expect(tab.session()).toBe('anon');

    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await settle();

    expect(tab.screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(tab.session()).toBe('anon');
    expect(await nextBearer(tab)).toBeNull();
    expect(h.server.hasLiveSession('a')).toBe(false);
  });

  it('S2: never revokes or adopts the session of an account that signed in meanwhile', async () => {
    const tab = await signedInTab();
    h.server.fault('/auth/logout', 'network');
    await clickLogOut(tab);
    h.server.signInElsewhere('b');

    fireEvent.click(within(tab.screen.getByRole('alert')).getByRole('button', { name: 'Retry' }));
    await settle();

    expect(h.server.requests('/auth/logout').filter((r) => r.bearerSub === 'b')).toEqual([]);
    expect(h.server.hasLiveSession('b')).toBe(true);
    expect(tab.screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(await nextBearer(tab)).toBeNull();
  });
});

describe('a logout the server may not have processed shows the banner', () => {
  type Arrange = (server: FakeAuthServer) => (() => Promise<void>) | void;

  const refreshFailures: [string, Arrange][] = [
    ['gets no response', (server) => server.fault('/auth/refresh', 'network')],
    ['gets a 503', (server) => server.fault('/auth/refresh', 503)],
    [
      'gets ROTATED_RECENTLY twice',
      (server) => {
        const first = server.hold('/auth/refresh');
        const retry = server.hold('/auth/refresh');
        return async () => {
          for (const hold of [first, retry]) {
            await arrival(hold);
            server.rotateElsewhere();
            hold.release();
          }
        };
      },
    ],
  ];

  it.each(refreshFailures)('S5: an idle logout whose refresh %s', async (_label, arrange) => {
    const tab = await signedInTab();
    h.server.expireAccessTokens();
    const during = arrange(h.server);
    await clickLogOut(tab);
    if (during) await during();
    await settle();

    expect(tab.screen.getByRole('alert')).toBeInTheDocument();
    expect(tab.session()).toBe('anon');
    expect(h.server.hasLiveSession('a')).toBe(true);
  });

  it.each([403, 429])('S6: logout refused with %i', async (status) => {
    const tab = await signedInTab();
    h.server.fault('/auth/logout', status);
    await clickLogOut(tab);

    expect(tab.screen.getByRole('alert')).toBeInTheDocument();
    expect(h.server.hasLiveSession('a')).toBe(true);
  });

  it('S6 (A4): a proxy that strips the CSRF header makes logout and refresh 401', async () => {
    const tab = await signedInTab();
    h.server.stripCsrfHeader();
    const mark = h.server.log.length;
    await clickLogOut(tab);

    expect(outcomes(since(mark)).slice(0, 2)).toEqual([
      ['/auth/logout', 401],
      ['/auth/refresh', 401],
    ]);
    expect(tab.screen.getByRole('alert')).toBeInTheDocument();
    expect(h.server.hasLiveSession('a')).toBe(true);
  });

  it('S6: a 200 with an HTML body is not a confirmed logout', async () => {
    const tab = await signedInTab();
    h.server.fault('/auth/logout', { status: 200, body: '<html></html>' });
    await clickLogOut(tab);

    expect(tab.screen.getByRole('alert')).toBeInTheDocument();
    expect(localStorage.getItem(SIGNOUT_MARKER)).toBe('a');
    expect(h.server.hasLiveSession('a')).toBe(true);
  });

  it('S11: shows "Signing out…" while logout hangs, then the banner at the request timeout', async () => {
    startFakeClock();
    const tab = await signedInTab();
    h.server.fault('/auth/logout', 'hang');
    await clickLogOut(tab);

    expect(tab.screen.getByText(/Signing out/).closest('[role="status"]')).not.toBeNull();
    expect(tab.session()).toBe('anon');
    expect(tab.screen.queryByRole('alert')).not.toBeInTheDocument();

    await elapse(AUTH_REQUEST_TIMEOUT_MS);

    expect(h.server.requests('/auth/logout').map((r) => r.status)).toEqual(['timeout']);
    expect(tab.screen.queryByText(/Signing out/)).not.toBeInTheDocument();
    const alert = tab.screen.getByRole('alert');
    expect(alert).toHaveTextContent(FAILED_COPY);
    expect(within(alert).getByRole('button', { name: 'Retry' })).toBeEnabled();
  });
});

describe('a logout the server confirmed shows no banner', () => {
  it('S5a: an idle logout refreshes inside the held lock and finishes', async () => {
    startFakeClock();
    const tab = await signedInTab();
    h.server.expireAccessTokens();
    const mark = h.server.log.length;
    await clickLogOut(tab);
    // Bounded in fake time: a refresh that waited on the lock logout holds would never finish.
    await elapse(3 * AUTH_REQUEST_TIMEOUT_MS);

    expect(outcomes(since(mark))).toEqual([
      ['/auth/logout', 401],
      ['/auth/refresh', 200],
      ['/auth/logout', 204],
    ]);
    expect(h.server.hasLiveSession('a')).toBe(false);
    expect(tab.screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(tab.screen.queryByText(/Signing out/)).not.toBeInTheDocument();
  });

  const confirmed: [string, (server: FakeAuthServer) => void][] = [
    ['a plain 204', () => undefined],
    [
      'an idle tab whose family already ended',
      (server) => {
        server.expireAccessTokens();
        server.revokeAll('a');
      },
    ],
    ["another user's cookie, sent with a valid bearer", (server) => server.signInElsewhere('b')],
  ];

  it.each(confirmed)('S7: %s', async (label, arrange) => {
    const tab = await signedInTab();
    arrange(h.server);
    await clickLogOut(tab);

    expect(tab.session()).toBe('anon');
    expect(tab.screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(tab.screen.queryByText(/Signing out/)).not.toBeInTheDocument();
    if (label.startsWith('another')) {
      expect(h.server.jarUser()).toBe('b');
      expect(h.server.hasLiveSession('b')).toBe(true);
    }
  });

  it('S21: a reuse 401 from the refresh inside logout counts as confirmed', async () => {
    const tab = await signedInTab();
    h.server.expireAccessTokens();
    const refresh = h.server.hold('/auth/refresh');
    await clickLogOut(tab);
    await arrival(refresh);
    h.server.rotateElsewhere();
    h.server.advance(GRACE_MS + 1);
    refresh.release();
    await settle();

    expect(h.server.requests('/auth/refresh').at(-1)!.status).toBe(401);
    expect(tab.screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(h.server.hasLiveSession('a')).toBe(false);
  });
});

describe('S13: auth requests are bounded by the request timeout', () => {
  it('sets timeout on refresh, logout and the restore /users/me', async () => {
    h.server.signInElsewhere('a');
    const tab = await h.openTab();
    tab.render(<tab.Header />);
    await settle();
    expect(tab.session()).toBe('user:a');
    await clickLogOut(tab);

    const sent = [
      ...tab.requests('/auth/refresh'),
      tab.requests('/users/me')[0]!,
      ...tab.requests('/auth/logout'),
    ];
    expect(sent.map((r) => [r.path, r.timeout])).toEqual(
      sent.map((r) => [r.path, AUTH_REQUEST_TIMEOUT_MS]),
    );
  });
});

describe('S24: an unconfirmed logout survives a reload (D2 marker)', () => {
  async function failedLogout(): Promise<Tab> {
    const tab = await signedInTab();
    h.server.fault('/auth/logout', 'network');
    await clickLogOut(tab);
    expect(tab.screen.getByRole('alert')).toBeInTheDocument();
    return tab;
  }

  async function reload(tab: Tab): Promise<{ reloaded: Tab; refresh: Hold }> {
    tab.unmount();
    const reloaded = await h.openTab();
    const refresh = h.server.hold('/auth/refresh');
    reloaded.render(<reloaded.Header />);
    await arrival(refresh);
    return { reloaded, refresh };
  }

  it('confirms the logout on the next load instead of restoring the session', async () => {
    const { reloaded, refresh } = await reload(await failedLogout());

    expect(reloaded.session()).toBe('anon');
    expect(reloaded.screen.getByText(/Signing out/)).toBeInTheDocument();
    refresh.release();
    await settle();

    expect(reloaded.requests('/users/me')).toEqual([]);
    expect(reloaded.requests('/auth/logout').map((r) => [r.bearerSub, r.status])).toEqual([
      ['a', 204],
    ]);
    expect(h.server.hasLiveSession('a')).toBe(false);
    expect(localStorage.getItem(SIGNOUT_MARKER)).toBeNull();
    expect(reloaded.session()).toBe('anon');
    expect(reloaded.screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the marker until a login clears it', async () => {
    const tab = await failedLogout();
    expect(localStorage.getItem(SIGNOUT_MARKER)).toBe('a');

    await act(() => tab.auth().login('a@x.com', 'pw'));
    await settle();

    expect(localStorage.getItem(SIGNOUT_MARKER)).toBeNull();
    expect(tab.screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('A6: sends no logout once another tab has signed in again', async () => {
    const other = await h.openTab();
    other.render();
    await settle();
    const tab = await failedLogout();
    const { reloaded, refresh } = await reload(tab);
    expect(reloaded.screen.getByText(/Signing out/)).toBeInTheDocument();

    // The other tab's login broadcast is lost: only the marker can tell the reloaded tab.
    h.channels.mute(true);
    await act(() => other.auth().login('a@x.com', 'pw'));
    await settle();
    refresh.release();
    await settle();

    expect(reloaded.requests('/auth/logout')).toEqual([]);
    expect(reloaded.session()).toBe('anon');
    expect(other.session()).toBe('user:a');
    // Nothing is left to confirm, so the reloaded tab must not stay stuck on "Signing out…".
    expect(reloaded.screen.queryByText(/Signing out/)).not.toBeInTheDocument();
    expect(reloaded.auth().canSignIn).toBe(true);
  });

  it('two tabs loading with the same marker send one logout and both settle', async () => {
    const failed = await failedLogout();
    failed.unmount();
    const first = await h.openTab();
    const second = await h.openTab();
    const refresh = h.server.hold('/auth/refresh');
    first.render(<first.Header />);
    await arrival(refresh);
    second.render(<second.Header />);
    await settle();
    refresh.release();
    await settle();

    // The original failed send, then exactly one confirmation between the two tabs.
    expect(h.server.requests('/auth/logout').map((r) => r.status)).toEqual(['network', 204]);
    for (const tab of [first, second]) {
      expect(tab.screen.queryByText(/Signing out/)).not.toBeInTheDocument();
      expect(tab.screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(tab.auth().canSignIn).toBe(true);
    }
    expect(localStorage.getItem(SIGNOUT_MARKER)).toBeNull();
  });
});

describe('W-1: a page load that overlaps a logout does not sign the account back in', () => {
  /** Tab 2's restore has refreshed and is waiting on /users/me when tab 1 logs out. */
  async function logoutDuringRestore(
    failLogout: boolean,
  ): Promise<{ first: Tab; second: Tab; profile: Hold }> {
    const first = await signedInTab();
    const profile = h.server.hold('/users/me', 'GET');
    const second = await h.openTab();
    second.render(<second.Header />);
    await arrival(profile);
    if (failLogout) h.server.fault('/auth/logout', 'network');
    return { first, second, profile };
  }

  async function expectAnonymous(tab: Tab): Promise<void> {
    expect(tab.session()).toBe('anon');
    expect(await nextBearer(tab)).toBeNull();
  }

  it('T-W1a: stays anonymous, keeps the marker, and a reload confirms the logout', async () => {
    const { first, second, profile } = await logoutDuringRestore(true);
    await clickLogOut(first);
    profile.release();
    await settle();

    await expectAnonymous(second);
    expect(localStorage.getItem(SIGNOUT_MARKER)).toBe('a');

    second.unmount();
    const reloaded = await h.openTab();
    reloaded.render(<reloaded.Header />);
    await settle();
    expect(reloaded.requests('/users/me')).toEqual([]);
    expect(reloaded.requests('/auth/logout').map((r) => r.status)).toEqual([204]);
    expect(h.server.hasLiveSession('a')).toBe(false);
  });

  it('T-W1b: stays anonymous when the logout is confirmed', async () => {
    const { first, second, profile } = await logoutDuringRestore(false);
    await clickLogOut(first);
    profile.release();
    await settle();

    await expectAnonymous(second);
  });

  it('T-W1c: stays anonymous and keeps the marker when the broadcast is lost', async () => {
    const { first, second, profile } = await logoutDuringRestore(true);
    h.channels.mute(true);
    await clickLogOut(first);
    profile.release();
    await settle();

    await expectAnonymous(second);
    expect(localStorage.getItem(SIGNOUT_MARKER)).toBe('a');
  });
});
