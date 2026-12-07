import { StrictMode, useEffect, type ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, within, type RenderResult } from '@testing-library/react';
import axios from 'axios';
import { afterEach, beforeEach, vi } from 'vitest';
import type { AuthContextValue } from '../store/auth-context';
import { FakeAuthServer, type LogEntry } from './fake-auth-server';
import { installFakeChannels, type FakeChannels } from './fake-channel';
import { installWebLocks, type WebLocksStub } from './web-locks';

export const REFRESH_LOCK = 'the-drop:refresh';
export const SIGNOUT_MARKER = 'the-drop:signout-pending';

async function importApp() {
  const [tokenStore, api, auth, useAuth, header, pageLayout, login, register, welcome, useProfile] =
    await Promise.all([
      import('../services/token-store'),
      import('../services/api'),
      import('../store/auth'),
      import('../hooks/useAuth'),
      import('../components/layout/Header'),
      import('../components/layout/PageLayout'),
      import('../pages/Login'),
      import('../pages/Register'),
      import('../pages/Welcome'),
      import('../hooks/useProfile'),
    ]);
  return {
    tokenStore,
    api,
    AuthProvider: auth.AuthProvider,
    useAuth: useAuth.useAuth,
    ProtectedRoute: useAuth.ProtectedRoute,
    AdminRoute: useAuth.AdminRoute,
    Header: header.Header,
    PageLayout: pageLayout.PageLayout,
    Login: login.default,
    Register: register.default,
    Welcome: welcome.default,
    useProfile: useProfile.useProfile,
  };
}

type Loaders = Record<string, () => Promise<unknown>>;
type Loaded<L extends Loaders> = { [K in keyof L]: Awaited<ReturnType<L[K]>> };

export type Tab<L extends Loaders = Record<never, never>> = Awaited<
  ReturnType<typeof importApp>
> & {
  id: number;
  /** Modules passed to loadTab, from this tab's module instances. */
  modules: Loaded<L>;
  store: Awaited<ReturnType<typeof importApp>>['tokenStore'];
  queryClient: QueryClient;
  /** Every pathname the tab's router has shown, in order. */
  locations: string[];
  /** Mounts `ui` inside this tab's router, query client and AuthProvider. */
  render(ui?: ReactNode, options?: { route?: string; strict?: boolean }): void;
  unmount(): void;
  screen: ReturnType<typeof within>;
  /** The latest auth context value. */
  auth(): AuthContextValue;
  /** 'loading', 'anon' or 'user:<id>'. */
  session(): string;
  requests(path?: string): LogEntry[];
};

/**
 * One browser tab: a fresh module graph (its own token store, axios clients and auth provider)
 * whose axios clients answer from `server`. React, the router and TanStack Query are external
 * dependencies, so every tab shares them as a real page would.
 *
 * Await each call before the next one: modules are imported between two vi.resetModules() calls.
 */
export async function loadTab<L extends Loaders = Record<never, never>>(
  server: FakeAuthServer,
  id: number,
  loaders?: L,
): Promise<Tab<L>> {
  vi.resetModules();
  // axios.create() copies the default adapter, so every client this tab's modules create
  // talks to the fake server.
  const adapter = server.adapterFor(id);
  const previous = axios.defaults.adapter;
  axios.defaults.adapter = adapter;
  let app: Awaited<ReturnType<typeof importApp>>;
  let modules: Loaded<L>;
  try {
    const entries = Object.entries(loaders ?? {});
    const [imported, extra] = await Promise.all([
      importApp(),
      Promise.all(entries.map(([, load]) => load())),
    ]);
    app = imported;
    modules = Object.fromEntries(entries.map(([key], i) => [key, extra[i]])) as Loaded<L>;
  } finally {
    axios.defaults.adapter = previous;
  }
  if (app.api.apiClient.defaults.adapter !== adapter) {
    throw new Error('loadTab: apiClient was not created with the fake server adapter');
  }

  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const locations: string[] = [];
  let latest: AuthContextValue | null = null;
  let view: RenderResult | null = null;

  function Probe() {
    const auth = app.useAuth();
    latest = auth;
    const label = auth.isLoading ? 'loading' : auth.user ? `user:${auth.user.id}` : 'anon';
    return <output data-testid="session">{label}</output>;
  }

  function LocationRecorder() {
    const location = useLocation();
    useEffect(() => {
      locations.push(location.pathname);
    }, [location]);
    return null;
  }

  const tab: Tab<L> = {
    ...app,
    id,
    modules,
    store: app.tokenStore,
    queryClient,
    locations,
    render(ui = null, { route = '/', strict = false } = {}) {
      const { AuthProvider } = app;
      const tree = (
        <MemoryRouter initialEntries={[route]}>
          <QueryClientProvider client={queryClient}>
            <AuthProvider>
              <Probe />
              <LocationRecorder />
              {ui}
            </AuthProvider>
          </QueryClientProvider>
        </MemoryRouter>
      );
      view = render(strict ? <StrictMode>{tree}</StrictMode> : tree);
      tab.screen = within(view.container);
    },
    unmount() {
      view?.unmount();
      view = null;
    },
    screen: within(document.body),
    auth() {
      if (!latest) throw new Error(`tab ${id} is not rendered`);
      return latest;
    },
    session() {
      return tab.screen.getByTestId('session').textContent ?? '';
    },
    requests: (path) => server.requests(path, id),
  };
  return tab;
}

export interface SessionHarness {
  server: FakeAuthServer;
  locks: WebLocksStub;
  channels: FakeChannels;
  /** URLs passed to window.location.assign: the interceptor's hard redirect to /login. */
  redirects: string[];
  openTab<L extends Loaders = Record<never, never>>(loaders?: L): Promise<Tab<L>>;
}

/**
 * Per-test browser: a fresh fake server, Web Locks, BroadcastChannel, an empty localStorage and a
 * recorded window.location.assign. Call once per describe or file; read the fields inside tests.
 */
export function setupSessionHarness(): SessionHarness {
  const harness = { redirects: [] as string[] } as unknown as SessionHarness;
  const originalLocation = window.location;
  let tabs = 0;

  beforeEach(() => {
    tabs = 0;
    harness.server = new FakeAuthServer();
    harness.locks = installWebLocks();
    harness.channels = installFakeChannels();
    harness.redirects = [];
    const redirects = harness.redirects;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: {
        ...originalLocation,
        pathname: '/',
        assign: (url: string | URL) => redirects.push(String(url)),
      },
    });
    localStorage.clear();
    harness.openTab = (loaders) => loadTab(harness.server, ++tabs, loaders);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    harness.channels.uninstall();
    harness.locks.uninstall();
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    localStorage.clear();
    onlineManager.setOnline(true);
  });

  return harness;
}

/** Fake setTimeout/clearTimeout only, so promises and React's scheduler still run. */
export function startFakeClock(): void {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
}

/** Lets pending requests, channel messages and React updates run to rest. */
export async function settle(rounds = 5): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
      else await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

/** Advances the fake clock inside act, then settles. */
export async function elapse(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await settle();
}
