import { act, fireEvent, waitFor } from '@testing-library/react';
import { useQuery } from '@tanstack/react-query';
import { Route, Routes } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import type { Hold } from '../test/fake-auth-server';
import { REFRESH_LOCK, settle, setupSessionHarness, type Tab } from '../test/tabs';

// Session-end behaviour across a logout or an account switch. W1-W6 and P1-P4 are the findings of
// the 2026-11-16 review (architecture/bfd7-review-fail-2026-11-16.md), not the 2026-12-07 code
// review's W-1 in session-logout.test.tsx. Logout outcomes and the BFD-7 guards are in
// session-logout.test.tsx and session-guards.test.tsx.

const h = setupSessionHarness();

const eventModules = {
  toggle: () => import('../components/events/EventStateToggle'),
  follow: () => import('../components/artists/FollowButton'),
  eventState: () => import('../hooks/useEventState'),
};

async function signIn(tab: Tab, userId: string): Promise<void> {
  await act(() => tab.auth().login(`${userId}@x.com`, 'pw'));
  await settle();
}

/** Signs in through the API and starts the session in the tab's store, as the auth provider does. */
async function apiSession(tab: Tab, userId: string): Promise<string> {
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

async function nextBearerOwner(tab: Tab): Promise<string | null> {
  await act(() => tab.api.apiClient.get('/genres'));
  return tab.requests('/genres').at(-1)!.bearerSub;
}

const dataKeys = (tab: Tab) =>
  tab.queryClient
    .getQueryCache()
    .getAll()
    .filter((q) => q.state.data !== undefined)
    .map((q) => q.queryKey);

describe('W1: per-user state on an open public page does not survive logout', () => {
  it('shows nothing selected and "Follow" after A logs out', async () => {
    h.server.route('GET', '/events/s', 'optional', ({ userId }) => [
      200,
      { id: 'e1', userState: userId === 'a' ? 'GOING' : null },
    ]);
    h.server.route('GET', '/artists/s', 'optional', ({ userId }) => [
      200,
      { isFollowed: userId === 'a' },
    ]);
    const tab = await h.openTab(eventModules);
    const { EventStateToggle } = tab.modules.toggle;
    const { FollowButton } = tab.modules.follow;
    function EventPage() {
      const event = useQuery({
        queryKey: ['event', 's'],
        queryFn: async () =>
          (await tab.api.apiClient.get<{ id: string; userState: string | null }>('/events/s')).data,
      });
      const artist = useQuery({
        queryKey: ['artist', 's'],
        queryFn: async () =>
          (await tab.api.apiClient.get<{ isFollowed: boolean }>('/artists/s')).data,
      });
      if (!event.data || !artist.data) return <div>page-loading</div>;
      return (
        <div>
          <EventStateToggle eventId="e1" />
          <FollowButton
            artistId="ar1"
            slug="s"
            isFollowed={artist.data.isFollowed}
            followerCount={1}
          />
        </div>
      );
    }
    tab.render(
      <Routes>
        <Route path="/" element={<tab.PageLayout />}>
          <Route path="events/:slug" element={<EventPage />} />
        </Route>
      </Routes>,
      { route: '/events/s' },
    );
    await settle();
    await signIn(tab, 'a');
    await waitFor(() =>
      expect(tab.screen.getByRole('button', { name: 'Going' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    expect(tab.screen.getByRole('button', { name: 'Following' })).toBeInTheDocument();

    await act(() => tab.auth().logout());

    await waitFor(() =>
      expect(tab.screen.getByRole('button', { name: 'Going' })).toHaveAttribute(
        'aria-pressed',
        'false',
      ),
    );
    expect(tab.screen.getByRole('button', { name: 'Follow' })).toBeInTheDocument();
    expect(tab.screen.queryByRole('button', { name: 'Following' })).not.toBeInTheDocument();
  });
});

describe('W1b: useEventState follows the event query instead of copying it once', () => {
  it('toggle clears when the cached event is dropped, with no remount', async () => {
    const tab = await h.openTab(eventModules);
    const { EventStateToggle } = tab.modules.toggle;
    tab.queryClient.setQueryData(['event', 's'], { id: 'e1', userState: 'GOING' });
    tab.render(<EventStateToggle eventId="e1" />);
    await settle();
    expect(tab.screen.getByRole('button', { name: 'Going' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    act(() => tab.queryClient.clear());
    expect(tab.screen.getByRole('button', { name: 'Going' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );

    act(() => {
      tab.queryClient.setQueryData(['event', 's'], { id: 'e1', userState: 'INTERESTED' });
    });
    expect(tab.screen.getByRole('button', { name: 'Interested' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });
});

describe('W2: a stale refresh that fails does not sign out the newer session', () => {
  it('P1: an interceptor refresh started under A fails after B signs in', async () => {
    const tab = await h.openTab();
    await apiSession(tab, 'a');
    h.server.expireAccessTokens();
    const refresh = h.server.hold('/auth/refresh');
    const request = tab.api.apiClient.get('/notifications').catch((e: unknown) => e);
    await arrival(refresh);

    const tokenB = await apiSession(tab, 'b');
    h.server.revokeAll('a');
    refresh.release();

    expect(await request).toBeInstanceOf(tab.api.StaleSessionError);
    expect(tab.requests('/auth/refresh').map((r) => r.status)).toEqual([401]);
    expect(tab.store.getAccessToken()).toBe(tokenB);
    expect(h.redirects).toEqual([]);
  });

  it('P2b: the mount restore fails after a login as B; B stays signed in', async () => {
    const tab = await h.openTab();
    const restore = h.server.hold('/auth/refresh');
    tab.render();
    await arrival(restore);
    expect(tab.session()).toBe('loading');

    await signIn(tab, 'b');
    restore.release();
    await settle();

    expect(tab.requests('/auth/refresh').map((r) => r.status)).toEqual([401]);
    expect(tab.session()).toBe('user:b');
    expect(await nextBearerOwner(tab)).toBe('b');
  });

  it('does not send a refresh whose session ended while it waited for the lock', async () => {
    const tab = await h.openTab();
    await apiSession(tab, 'a');
    h.server.expireAccessTokens();
    const releaseLock = await h.locks.acquire(REFRESH_LOCK);
    const request = tab.api.apiClient.get('/notifications').catch((e: unknown) => e);
    await waitFor(() => expect(h.locks.waiting(REFRESH_LOCK)).toBe(1));

    tab.store.endLocalSession();
    releaseLock();

    expect(await request).toBeInstanceOf(tab.api.StaleSessionError);
    expect(tab.requests('/auth/refresh')).toEqual([]);
  });
});

describe('W4: the mount restore re-checks the session after /users/me', () => {
  it('P3: a login and logout land while /users/me is out; the tab stays signed out', async () => {
    h.server.signInElsewhere('a');
    const tab = await h.openTab();
    const me = h.server.hold('/users/me', 'GET');
    tab.render();
    await arrival(me);

    await signIn(tab, 'b');
    await act(() => tab.auth().logout());
    await settle();
    me.release();
    await settle();

    expect(tab.session()).toBe('anon');
    expect(await nextBearerOwner(tab)).toBeNull();
  });
});

describe('W3: a refresh that returns another account ends the session', () => {
  it('P4: the interceptor refresh returns B while A is shown', async () => {
    const tab = await h.openTab();
    tab.render();
    await settle();
    await signIn(tab, 'a');
    h.server.signInElsewhere('b');
    h.server.expireAccessTokens();

    await act(() => tab.api.apiClient.get('/notifications').catch(() => undefined));
    await settle();

    expect(tab.session()).toBe('anon');
    expect(await nextBearerOwner(tab)).toBeNull();
    expect(dataKeys(tab)).toEqual([]);
    expect(h.server.hasLiveSession('b')).toBe(true);
  });
});

describe('W5: anonymous to signed-in refetches viewer fields', () => {
  it('a mounted public query is refetched with the new token', async () => {
    h.server.route('GET', '/events/s', 'optional', ({ userId }) => [
      200,
      { id: 'e1', userState: userId === 'a' ? 'GOING' : null },
    ]);
    const tab = await h.openTab();
    function View() {
      const q = useQuery({
        queryKey: ['event', 's'],
        queryFn: async () =>
          (await tab.api.apiClient.get<{ userState: string | null }>('/events/s')).data,
      });
      return <div data-testid="us">{q.data ? String(q.data.userState) : 'loading'}</div>;
    }
    tab.render(<View />);
    await waitFor(() => expect(tab.screen.getByTestId('us')).toHaveTextContent('null'));

    await signIn(tab, 'a');

    await waitFor(() => expect(tab.screen.getByTestId('us')).toHaveTextContent('GOING'));
  });
});

describe('W6: logout waits for an in-flight refresh', () => {
  it('sends /auth/logout only after the pending refresh settled', async () => {
    const tab = await h.openTab();
    tab.render(<tab.Header />);
    await settle();
    await signIn(tab, 'a');
    h.server.expireAccessTokens();
    const mark = h.server.log.length;
    const refresh = h.server.hold('/auth/refresh');
    const request = tab.api.apiClient.get('/notifications').catch((e: unknown) => e);
    await arrival(refresh);

    fireEvent.click(tab.screen.getByRole('button', { name: 'Log out' }));
    await settle();
    expect(h.server.requests('/auth/logout')).toEqual([]);

    refresh.release();
    await act(async () => {
      await request;
    });
    await settle();

    const held = h.server.log.slice(mark).find((r) => r.path === '/auth/refresh')!;
    const logouts = h.server.requests('/auth/logout');
    expect(logouts.length).toBeGreaterThan(0);
    expect(logouts.every((r) => r.seq > held.seq)).toBe(true);
    expect(logouts.at(-1)!.status).toBe(204);
    expect(tab.session()).toBe('anon');
  });
});

describe('cross-tab: BroadcastChannel', () => {
  async function twoTabsSignedInAs(userId: string): Promise<[Tab, Tab]> {
    const one = await h.openTab();
    const two = await h.openTab();
    one.render();
    two.render();
    await settle();
    await signIn(one, userId);
    await signIn(two, userId);
    return [one, two];
  }

  it('a logout in one tab signs the other out', async () => {
    const [one, two] = await twoTabsSignedInAs('a');
    expect(two.session()).toBe('user:a');

    await act(() => one.auth().logout());
    await settle();

    expect(one.session()).toBe('anon');
    expect(two.session()).toBe('anon');
    expect(await nextBearerOwner(two)).toBeNull();
  });

  it('a login as another user in one tab ends the other tab, which does not adopt it', async () => {
    const [one, two] = await twoTabsSignedInAs('a');

    await signIn(two, 'b');
    await settle();

    expect(two.session()).toBe('user:b');
    expect(one.session()).toBe('anon');
    expect(await nextBearerOwner(one)).toBeNull();
  });

  it('a login by the same user in another tab leaves this tab alone', async () => {
    const [one, two] = await twoTabsSignedInAs('a');
    await settle();

    expect(one.session()).toBe('user:a');
    expect(two.session()).toBe('user:a');
  });
});

describe('a mutation response for A that lands after the switch does not touch B', () => {
  it("useEventState does not write A's state into B's event cache", async () => {
    h.server.route('GET', '/events/s', 'optional', () => [200, { id: 'e1', userState: null }]);
    h.server.route('PUT', '/events/e1/state', 'required', ({ body }) => [
      200,
      { data: { state: (body as { state: string }).state } },
    ]);
    const tab = await h.openTab(eventModules);
    const { useEventState } = tab.modules.eventState;
    let setState: (state: 'GOING') => void = () => undefined;
    function View() {
      const q = useQuery({
        queryKey: ['event', 's'],
        queryFn: async () =>
          (await tab.api.apiClient.get<{ id: string; userState: string | null }>('/events/s')).data,
      });
      const eventState = useEventState('e1');
      setState = eventState.setState;
      return <div data-testid="cur">{q.data ? String(eventState.currentState) : 'loading'}</div>;
    }
    // The remount on user change that PageLayout applies to the routed page.
    function Keyed() {
      const { user } = tab.useAuth();
      return <View key={user?.id ?? 'anon'} />;
    }
    tab.render(<Keyed />);
    await settle();
    await signIn(tab, 'a');
    await waitFor(() => expect(tab.screen.getByTestId('cur')).toHaveTextContent('null'));
    const put = h.server.hold('/events/e1/state', 'PUT');
    act(() => setState('GOING'));
    await arrival(put);

    await act(() => tab.auth().logout());
    await settle();
    await signIn(tab, 'b');
    await waitFor(() => expect(tab.queryClient.getQueryData(['event', 's'])).toBeDefined());

    // The invalidate that follows a write would refetch B's real state, so watch every cache
    // change rather than only the final value.
    const seen: unknown[] = [];
    const unsubscribe = tab.queryClient.getQueryCache().subscribe(() => {
      seen.push(
        (tab.queryClient.getQueryData(['event', 's']) as { userState?: string | null })?.userState,
      );
    });
    put.release();
    await settle();
    unsubscribe();

    expect(seen).not.toContain('GOING');
    expect(
      (tab.queryClient.getQueryData(['event', 's']) as { userState: string | null }).userState,
    ).toBeNull();
    expect(tab.screen.getByTestId('cur')).toHaveTextContent('null');
  });
});
