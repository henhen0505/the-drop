import { act, fireEvent, waitFor } from '@testing-library/react';
import { Link, Route, Routes } from 'react-router-dom';
import { onlineManager } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { settle, setupSessionHarness, type SessionHarness, type Tab } from '../test/tabs';

// S25 (plan check A8): every way a session ends empties both TanStack caches before anything else
// renders. Welcome writes genre preferences, so a query or a paused mutation that survived an end
// would become a write to the wrong account.

const h = setupSessionHarness();

const GENRE_PREFS = '/users/me/genre-preferences';

function App({ tab }: { tab: Tab }) {
  function ProfileName() {
    return <p data-testid="profile">{tab.useProfile().profile?.displayName ?? 'none'}</p>;
  }
  function SignedInOnly() {
    return tab.useAuth().user ? <ProfileName /> : null;
  }
  return (
    <>
      <SignedInOnly />
      <Routes>
        <Route path="/login" element={<Link to="/register">Create an account</Link>} />
        <Route path="/register" element={<tab.Register />} />
        <Route path="/" element={<tab.PageLayout />}>
          <Route
            path="welcome"
            element={
              <tab.ProtectedRoute>
                <tab.Welcome />
              </tab.ProtectedRoute>
            }
          />
        </Route>
      </Routes>
    </>
  );
}

const checkbox = (tab: Tab, name: string) =>
  tab.screen.getByRole('checkbox', { name }) as HTMLInputElement;

/** A is on /welcome with profile and saved genres cached, and a genre save paused offline. */
async function adaWithPausedSave(): Promise<Tab> {
  h.server.accountOf('a').genreIds = ['g-deep'];
  h.server.signInElsewhere('a');
  const tab = await h.openTab();
  tab.render(<App tab={tab} />, { route: '/welcome' });
  await waitFor(() => expect(checkbox(tab, 'Deep House').checked).toBe(true));
  expect(tab.screen.getByTestId('profile')).toHaveTextContent('Ada');

  onlineManager.setOnline(false);
  fireEvent.click(checkbox(tab, 'Tech House'));
  fireEvent.click(tab.screen.getByRole('button', { name: 'Save and continue' }));
  await settle();
  expect(
    tab.queryClient
      .getMutationCache()
      .getAll()
      .map((m) => m.state.isPaused),
  ).toEqual([true]);
  return tab;
}

async function otherTab(harness: SessionHarness, userId: string): Promise<Tab> {
  const other = await harness.openTab();
  other.render();
  await settle();
  await act(() => other.auth().login(`${userId}@x.com`, 'pw'));
  await settle();
  return other;
}

const endPaths: [string, (tab: Tab) => Promise<void>][] = [
  [
    'logout',
    async (tab) => {
      fireEvent.click(tab.screen.getByRole('button', { name: 'Log out' }));
    },
  ],
  [
    'a definitive refresh failure',
    async (tab) => {
      h.server.expireAccessTokens();
      h.server.revokeAll('a');
      await act(() => tab.api.apiClient.get('/notifications').catch(() => undefined));
    },
  ],
  [
    'a refresh that returns another account',
    async (tab) => {
      h.server.signInElsewhere('b');
      h.server.expireAccessTokens();
      await act(() => tab.api.apiClient.get('/notifications').catch(() => undefined));
    },
  ],
  [
    'a logout in another tab',
    async () => {
      const other = await otherTab(h, 'a');
      await act(() => other.auth().logout());
    },
  ],
  ['a login as B in another tab', async () => void (await otherTab(h, 'b'))],
];

describe('S25: every session end empties the query and mutation caches', () => {
  it.each(endPaths)('after %s', async (_label, end) => {
    const tab = await adaWithPausedSave();
    await end(tab);
    await settle();

    expect(tab.session()).toBe('anon');
    // An observer still mounted during the end render may re-add its key, empty; data may not survive.
    const withData = tab.queryClient
      .getQueryCache()
      .getAll()
      .filter((q) => q.state.data !== undefined);
    expect(withData.map((q) => q.queryKey)).toEqual([]);
    expect(tab.queryClient.getMutationCache().getAll()).toEqual([]);

    act(() => onlineManager.setOnline(true));
    await settle();
    expect(h.server.requests(GENRE_PREFS).filter((r) => r.method === 'PUT')).toEqual([]);
  });

  it("after A's logout, a new account registers onto /welcome and saves only its own choice", async () => {
    const tab = await adaWithPausedSave();
    fireEvent.click(tab.screen.getByRole('button', { name: 'Log out' }));
    await settle();

    fireEvent.click(tab.screen.getByRole('link', { name: 'Create an account' }));
    fireEvent.change(tab.screen.getByLabelText('Display name'), { target: { value: 'Cy' } });
    fireEvent.change(tab.screen.getByLabelText('Email'), { target: { value: 'cy@x.com' } });
    fireEvent.change(tab.screen.getByLabelText('Password'), { target: { value: 'password1' } });
    fireEvent.click(tab.screen.getByRole('button', { name: 'Create account' }));
    await settle();
    expect(tab.session()).toBe('user:cy');
    expect(tab.locations.at(-1)).toBe('/welcome');

    // Reconnecting is when a surviving paused save would fire, now under the new account's token.
    act(() => onlineManager.setOnline(true));
    await waitFor(() => expect(checkbox(tab, 'Drum & Bass')).toBeInTheDocument());
    expect(checkbox(tab, 'Deep House').checked).toBe(false);
    expect(checkbox(tab, 'Tech House').checked).toBe(false);

    fireEvent.click(checkbox(tab, 'Drum & Bass'));
    fireEvent.click(tab.screen.getByRole('button', { name: 'Save and continue' }));
    await settle();

    const puts = h.server.requests(GENRE_PREFS).filter((r) => r.method === 'PUT');
    expect(puts.map((r) => [r.bearerSub, r.body])).toEqual([['cy', { genreIds: ['g-dnb'] }]]);
    expect(h.server.accountOf('a').genreIds).toEqual(['g-deep']);
  });
});
