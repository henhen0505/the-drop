import { act, fireEvent, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GRACE_MS, type FakeAuthServer, type Hold, type LogEntry } from '../test/fake-auth-server';
import { settle, setupSessionHarness, type Tab } from '../test/tabs';

// BFD-7 guards on who may hold a token (plan I1-I4) and what ends a session (I5, I6). Each test
// drives the client only through AuthProvider, Header and apiClient.

const h = setupSessionHarness();

async function signedInTab(): Promise<Tab> {
  const tab = await h.openTab();
  tab.render(<tab.Header />);
  await settle();
  await act(() => tab.auth().login('a@x.com', 'pw'));
  await settle();
  expect(tab.session()).toBe('user:a');
  return tab;
}

async function arrival(hold: Hold): Promise<void> {
  await waitFor(() => expect(hold.isWaiting(), 'the held request was never sent').toBe(true));
}

async function settled<T>(request: Promise<T>): Promise<T | unknown> {
  let outcome: T | unknown;
  await act(async () => {
    outcome = await request.catch((error: unknown) => error);
  });
  await settle();
  return outcome;
}

const since = (mark: number, path?: string): LogEntry[] =>
  h.server.log.slice(mark).filter((r) => path === undefined || r.path === path);

const logoutMessages = () =>
  h.channels.posted.filter((m) => (m.data as { type?: unknown } | null)?.type === 'logout');

describe('an anonymous tab never gets a token by refreshing', () => {
  it('S14: a 401 on a request sent without a token triggers no refresh', async () => {
    const tab = await signedInTab();
    h.server.fault('/auth/logout', 'network');
    fireEvent.click(tab.screen.getByRole('button', { name: 'Log out' }));
    await settle();
    expect(tab.screen.getByRole('alert')).toBeInTheDocument();
    expect(h.server.jarUser()).toBe('a');
    const mark = h.server.log.length;

    const error = await settled(tab.api.apiClient.get('/notifications'));
    await act(() => tab.api.apiClient.get('/genres'));

    expect(since(mark, '/auth/refresh')).toEqual([]);
    expect(since(mark).filter((r) => r.bearer !== null)).toEqual([]);
    expect(error).toMatchObject({ response: { status: 401 } });
  });
});

describe('a result from an ended session is dropped', () => {
  it('S15: a 401 that arrives after a confirmed logout is stale', async () => {
    const tab = await signedInTab();
    const held = h.server.hold('/users/me/genre-preferences');
    const request = settled(tab.api.apiClient.get('/users/me/genre-preferences'));
    await arrival(held);

    fireEvent.click(tab.screen.getByRole('button', { name: 'Log out' }));
    await settle();
    expect(h.server.requests('/auth/logout').at(-1)!.status).toBe(204);
    const mark = h.server.log.length;
    h.server.expireAccessTokens();
    held.release();
    const outcome = await request;

    expect(since(mark, '/auth/refresh')).toEqual([]);
    expect(h.redirects).toEqual([]);
    expect(logoutMessages()).toHaveLength(1);
    expect(outcome).toBeInstanceOf(tab.api.StaleSessionError);
  });

  it('S16: a profile save that lands after an unconfirmed logout does not sign A back in', async () => {
    const tab = await h.openTab();
    let save: ReturnType<typeof tab.useProfile>['update'] | undefined;
    function ProfileEditor() {
      save = tab.useProfile().update;
      return null;
    }
    function SignedInOnly() {
      return tab.useAuth().user ? <ProfileEditor /> : null;
    }
    tab.render(
      <>
        <tab.Header />
        <SignedInOnly />
      </>,
    );
    await settle();
    await act(() => tab.auth().login('a@x.com', 'pw'));
    await settle();

    const patch = h.server.hold('/users/me', 'PATCH');
    act(() => save!({ displayName: 'Ada L' }));
    await arrival(patch);
    h.server.fault('/auth/logout', 'network');
    fireEvent.click(tab.screen.getByRole('button', { name: 'Log out' }));
    await settle();
    expect(tab.screen.getByRole('alert')).toBeInTheDocument();
    const mark = h.server.log.length;

    patch.release();
    await settle();

    expect(tab.session()).toBe('anon');
    expect(since(mark, '/auth/refresh')).toEqual([]);
    expect(since(mark, '/users/me').filter((r) => r.method === 'GET')).toEqual([]);
  });
});

describe('a refreshed token for anyone but the owner ends the session', () => {
  it('S17: an opaque token ends the session locally and is never sent', async () => {
    const tab = await signedInTab();
    const opaque = h.server.issueOpaqueNext();
    h.server.expireAccessTokens();
    const postedBefore = h.channels.posted.length;

    const outcome = await settled(tab.api.apiClient.get('/notifications'));

    expect(h.server.log.filter((r) => r.bearer === opaque)).toEqual([]);
    expect(tab.session()).toBe('anon');
    expect(h.channels.posted.slice(postedBefore)).toEqual([]);
    expect(h.redirects).toEqual([]);
    expect(outcome).toBeInstanceOf(tab.api.StaleSessionError);
  });
});

describe('S21: Session ended and reuse are definitive', () => {
  type Arrange = (server: FakeAuthServer) => (() => Promise<void>) | void;

  // Reuse: this tab's refresh presents a cookie another tab rotated more than GRACE_MS ago.
  const answers: [string, Arrange][] = [
    ['Session ended', (server) => server.revokeAll('a')],
    [
      'reuse',
      (server) => {
        const refresh = server.hold('/auth/refresh');
        return async () => {
          await arrival(refresh);
          server.rotateElsewhere();
          server.advance(GRACE_MS + 1);
          refresh.release();
        };
      },
    ],
  ];

  it.each(answers)(
    'interceptor: %s ends the session, broadcasts and redirects',
    async (_label, arrange) => {
      const tab = await signedInTab();
      h.server.expireAccessTokens();
      const during = arrange(h.server);
      const request = settled(tab.api.apiClient.get('/notifications'));
      if (during) await during();
      await request;

      expect(h.server.requests('/auth/refresh').at(-1)!.status).toBe(401);
      expect(tab.session()).toBe('anon');
      expect(logoutMessages()).toHaveLength(1);
      expect(h.redirects).toEqual(['/login']);
    },
  );

  it.each(answers)('restore: %s leaves the tab anonymous and silent', async (_label, arrange) => {
    h.server.signInElsewhere('a');
    const during = arrange(h.server);
    const tab = await h.openTab();
    tab.render(<tab.Header />);
    if (during) await during();
    await settle();

    expect(tab.requests('/auth/refresh').at(-1)!.status).toBe(401);
    expect(tab.session()).toBe('anon');
    expect(h.channels.posted).toEqual([]);
    expect(h.redirects).toEqual([]);
  });
});
