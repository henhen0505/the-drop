import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient, sessionClient } from '../services/api';
import { endLocalSession } from '../services/token-store';
import { useAuth } from '../hooks/useAuth';
import { useProfile } from '../hooks/useProfile';
import { useNotifications } from '../hooks/useNotifications';
import { AuthProvider } from './auth';

const USERS: Record<string, { id: string; displayName: string }> = {
  'Bearer tok-a': { id: 'a', displayName: 'Ada' },
  'Bearer tok-b': { id: 'b', displayName: 'Bob' },
};

function authUser(id: 'a' | 'b') {
  const u = USERS[`Bearer tok-${id}`]!;
  return {
    id: u.id,
    email: `${u.id}@example.com`,
    displayName: u.displayName,
    role: 'USER',
    avatarUrl: null,
  };
}

function Dashboard() {
  const { profile } = useProfile();
  const { notifications } = useNotifications();
  return (
    <div>
      <div data-testid="profile">{profile ? profile.displayName : 'none'}</div>
      <div data-testid="notes">{notifications.map((n) => n.id).join(',') || 'none'}</div>
    </div>
  );
}

let auth: ReturnType<typeof useAuth>;
function Shell() {
  auth = useAuth();
  if (auth.isLoading) return <div>loading</div>;
  return auth.isAuthenticated ? <Dashboard /> : <div>signed-out</div>;
}

describe('per-user query cache is dropped when a session ends or switches', () => {
  let apiMock: MockAdapter;
  let refreshMock: MockAdapter;
  let client: QueryClient;

  function Providers({ children }: { children: ReactNode }) {
    const [c] = useState(client);
    return (
      <QueryClientProvider client={c}>
        <AuthProvider>{children}</AuthProvider>
      </QueryClientProvider>
    );
  }

  const getCalls = (url: string) => apiMock.history.get.filter((r) => r.url === url).length;
  const meReply = (config: { headers?: unknown }): [number, unknown] => {
    const headers = config.headers as Record<string, unknown> | undefined;
    const u = USERS[String(headers?.Authorization)];
    return u
      ? [200, { data: { ...u, role: 'USER' } }]
      : [401, { error: { code: 'UNAUTHORIZED', message: 'x' } }];
  };

  beforeEach(() => {
    endLocalSession();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    apiMock = new MockAdapter(apiClient);
    refreshMock = new MockAdapter(sessionClient);
    refreshMock.onPost('/auth/refresh').reply(401, {
      error: { code: 'UNAUTHORIZED', message: 'no session' },
    });
    for (const id of ['a', 'b'] as const) {
      apiMock.onPost('/auth/login', { email: `${id}@example.com`, password: 'pw' }).reply(200, {
        data: { user: authUser(id), accessToken: `tok-${id}` },
      });
    }
    apiMock.onGet('/users/me').reply(meReply);
    apiMock.onGet('/notifications').reply((config) => {
      const headers = config.headers as Record<string, unknown> | undefined;
      const u = USERS[String(headers?.Authorization)];
      return [200, { data: u ? [{ id: `note-${u.id}` }] : [], cursor: null, unreadCount: 1 }];
    });
    // Logout goes out on the session client, never through apiClient's interceptors.
    refreshMock.onPost('/auth/logout').reply(204);
  });

  afterEach(() => {
    apiMock.restore();
    refreshMock.restore();
    client.clear();
    vi.restoreAllMocks();
  });

  async function signInAs(id: 'a' | 'b') {
    await act(async () => {
      await auth.login(`${id}@example.com`, 'pw');
    });
  }

  it('logout empties the cache and nothing refetches the old user', async () => {
    render(
      <Providers>
        <Shell />
      </Providers>,
    );
    await screen.findByText('signed-out');
    await signInAs('a');
    await waitFor(() => expect(screen.getByTestId('profile')).toHaveTextContent('Ada'));
    await waitFor(() => expect(screen.getByTestId('notes')).toHaveTextContent('note-a'));
    expect(client.getQueryData(['profile'])).toBeDefined();

    await act(async () => {
      await auth.logout();
    });

    expect(refreshMock.history.post.some((r) => r.url === '/auth/logout')).toBe(true);
    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    const meCalls = getCalls('/users/me');
    const noteCalls = getCalls('/notifications');
    await new Promise((r) => setTimeout(r, 50));
    expect(getCalls('/users/me')).toBe(meCalls);
    expect(getCalls('/notifications')).toBe(noteCalls);
    expect(screen.getByText('signed-out')).toBeInTheDocument();
  });

  it('a refresh failure that signs the user out clears the cache', async () => {
    const original = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...original, pathname: '/profile', assign: vi.fn() },
    });
    try {
      apiMock.onGet('/other').reply(401, { error: { code: 'UNAUTHORIZED', message: 'expired' } });
      render(
        <Providers>
          <Shell />
        </Providers>,
      );
      await screen.findByText('signed-out');
      await signInAs('a');
      await waitFor(() => expect(screen.getByTestId('profile')).toHaveTextContent('Ada'));

      await act(async () => {
        await apiClient.get('/other').catch(() => undefined);
      });

      await waitFor(() => expect(screen.getByText('signed-out')).toBeInTheDocument());
      expect(client.getQueryCache().getAll()).toHaveLength(0);
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: original });
    }
  });

  it('logging in as user B after A shows no A data and fetches B', async () => {
    render(
      <Providers>
        <Shell />
      </Providers>,
    );
    await screen.findByText('signed-out');
    await signInAs('a');
    await waitFor(() => expect(screen.getByTestId('profile')).toHaveTextContent('Ada'));
    const callsBefore = getCalls('/users/me');

    // No logout in between: the session switches directly.
    await signInAs('b');

    expect(screen.queryByText('Ada')).not.toBeInTheDocument();
    expect(screen.queryByText('note-a')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByTestId('profile')).toHaveTextContent('Bob'));
    await waitFor(() => expect(screen.getByTestId('notes')).toHaveTextContent('note-b'));
    expect(getCalls('/users/me')).toBeGreaterThan(callsBefore);
    expect(screen.queryByText('Ada')).not.toBeInTheDocument();
  });

  it('a response for A that resolves after logout does not repopulate the cache', async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let hold = false;
    apiMock.onGet('/users/me').reply(async (config) => {
      if (hold) await gate;
      return meReply(config);
    });

    render(
      <Providers>
        <Shell />
      </Providers>,
    );
    await screen.findByText('signed-out');
    await signInAs('a');
    await waitFor(() => expect(screen.getByTestId('profile')).toHaveTextContent('Ada'));

    // A fresh A fetch that stays pending across the logout.
    hold = true;
    const late = client.fetchQuery({
      queryKey: ['profile', 'late'],
      queryFn: () => apiClient.get('/users/me').then((r) => r.data as unknown),
    });
    late.catch(() => undefined);
    await waitFor(() => expect(client.isFetching()).toBeGreaterThan(0));

    await act(async () => {
      await auth.logout();
    });
    expect(client.getQueryCache().getAll()).toHaveLength(0);

    release?.();
    await new Promise((r) => setTimeout(r, 50));

    expect(client.getQueryCache().getAll()).toHaveLength(0);
    expect(client.getQueryData(['profile', 'late'])).toBeUndefined();
  });
});
