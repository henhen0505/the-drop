import { useEffect } from 'react';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../services/api';
import { AuthContext, type AuthContextValue } from '../store/auth-context';
import { settle, setupSessionHarness, startFakeClock, type Tab } from '../test/tabs';
import Login from './Login';

// Login's half of the sign-in guard (plan §4 canSignIn, plan check A9).

function fillAndSubmit(within: Pick<typeof screen, 'getByLabelText' | 'getByRole'> = screen) {
  fireEvent.change(within.getByLabelText('Email'), { target: { value: 'b@x.com' } });
  fireEvent.change(within.getByLabelText('Password'), { target: { value: 'pw' } });
  fireEvent.submit(within.getByRole('button', { name: 'Log in' }).closest('form')!);
}

describe('Login with the real session', () => {
  const h = setupSessionHarness();

  function routes(tab: Tab) {
    return (
      <Routes>
        <Route path="/login" element={<tab.Login />} />
        <Route
          path="/"
          element={
            <>
              <tab.Header />
              <Link to="/login">to login</Link>
            </>
          }
        />
      </Routes>
    );
  }

  it('cannot submit while the session restore runs', async () => {
    const tab = await h.openTab();
    const restore = h.server.hold('/auth/refresh');
    tab.render(routes(tab), { route: '/login' });
    await settle();
    expect(restore.isWaiting()).toBe(true);

    expect(tab.screen.getByRole('button', { name: 'Log in' })).toBeDisabled();
    fillAndSubmit(tab.screen);
    await settle();
    expect(h.server.requests('/auth/login')).toEqual([]);
    restore.release();
    await settle();
  });

  it('S19: cannot submit while a logout is still being confirmed', async () => {
    startFakeClock();
    const tab = await h.openTab();
    tab.render(routes(tab));
    await settle();
    await act(() => tab.auth().login('a@x.com', 'pw'));
    await settle();
    h.server.fault('/auth/logout', 'hang');
    fireEvent.click(tab.screen.getByRole('button', { name: 'Log out' }));
    await settle();

    fireEvent.click(tab.screen.getByRole('link', { name: 'to login' }));
    await settle();
    const logins = h.server.requests('/auth/login').length;
    expect(tab.screen.getByRole('button', { name: 'Log in' })).toBeDisabled();
    fillAndSubmit(tab.screen);
    await settle();
    expect(h.server.requests('/auth/login')).toHaveLength(logins);
  });
});

describe('Login redirects', () => {
  const ADA = {
    id: 'a',
    email: 'a@x.com',
    displayName: 'Ada',
    role: 'USER' as const,
    avatarUrl: null,
  };
  const signedInAsAda = { user: ADA, isAuthenticated: true, canSignIn: false };

  function authValue(overrides: Partial<AuthContextValue> = {}): AuthContextValue {
    return {
      user: null,
      isAuthenticated: false,
      isLoading: false,
      canSignIn: true,
      logoutPending: false,
      logoutFailed: false,
      login: vi.fn(),
      register: vi.fn(),
      logout: vi.fn(),
      loginWithGoogle: vi.fn(),
      retryLogout: vi.fn(),
      updateUser: vi.fn(),
      ...overrides,
    } as AuthContextValue;
  }

  function renderLogin(initial: AuthContextValue) {
    const paths: string[] = [];
    function Recorder() {
      const location = useLocation();
      useEffect(() => {
        paths.push(location.pathname);
      }, [location]);
      return null;
    }
    const tree = (value: AuthContextValue) => (
      <MemoryRouter
        initialEntries={[{ pathname: '/login', state: { from: { pathname: '/submit' } } }]}
      >
        <AuthContext.Provider value={value}>
          <Recorder />
          <Routes>
            <Route path="/login" element={<Login />} />
            <Route path="*" element={<p>elsewhere</p>} />
          </Routes>
        </AuthContext.Provider>
      </MemoryRouter>
    );
    const view = render(tree(initial));
    return { paths, rerender: (value: AuthContextValue) => view.rerender(tree(value)) };
  }

  it('sends a signed-in visitor on to where they came from', () => {
    const page = renderLogin(authValue(signedInAsAda));
    expect(page.paths).toEqual(['/login', '/submit']);
  });

  it('A9: its own sign-in navigates once, after login() resolves', async () => {
    let finish: () => void = () => undefined;
    const login = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const page = renderLogin(authValue({ login }));
    fillAndSubmit();
    expect(login).toHaveBeenCalledTimes(1);

    page.rerender(authValue({ ...signedInAsAda, login }));
    expect(page.paths.at(-1)).toBe('/login');

    await act(async () => finish());
    expect(page.paths).toEqual(['/login', '/submit']);
  });

  it('a rejected sign-in shows the error and stays put', async () => {
    const login = vi.fn(() =>
      Promise.reject(
        new ApiRequestError(
          { error: { code: 'UNAUTHORIZED', message: 'Invalid email or password' } },
          401,
        ),
      ),
    );
    const page = renderLogin(authValue({ login }));
    fillAndSubmit();
    await act(async () => undefined);

    expect(screen.getByText('Invalid email or password')).toBeInTheDocument();
    expect(page.paths).toEqual(['/login']);
  });

  it('W1: a throttled sign-in (429) shows the server message and the form stays usable', async () => {
    const message = 'Too many sign-in attempts. Try again in 2 minutes.';
    const login = vi.fn(() =>
      Promise.reject(
        new ApiRequestError(
          {
            error: {
              code: 'RATE_LIMITED',
              message,
              details: { retryAfterSeconds: 90, scope: 'account' },
            },
          },
          429,
        ),
      ),
    );
    const page = renderLogin(authValue({ login }));
    fillAndSubmit();
    await act(async () => undefined);

    expect(screen.getByText(message)).toBeInTheDocument();
    expect(page.paths).toEqual(['/login']);
    // Nothing is disabled or cleared: the person can fix a typo and try again once the wait is over.
    expect(screen.getByRole('button', { name: 'Log in' })).toBeEnabled();
    expect(screen.getByLabelText('Email')).toHaveValue('b@x.com');
    fillAndSubmit();
    await act(async () => undefined);
    expect(login).toHaveBeenCalledTimes(2);
  });
});

describe('Login reset link and notice', () => {
  function renderLogin(state?: unknown) {
    const auth = {
      user: null,
      isAuthenticated: false,
      isLoading: false,
      canSignIn: true,
      logoutPending: false,
      logoutFailed: false,
      login: vi.fn(),
      register: vi.fn(),
      logout: vi.fn(),
      loginWithGoogle: vi.fn(),
      retryLogout: vi.fn(),
      updateUser: vi.fn(),
    } as AuthContextValue;
    render(
      <MemoryRouter initialEntries={[{ pathname: '/login', state }]}>
        <AuthContext.Provider value={auth}>
          <Login />
        </AuthContext.Provider>
      </MemoryRouter>,
    );
  }

  it('links to /forgot-password', () => {
    renderLogin();
    expect(screen.getByRole('link', { name: /forgot/i })).toHaveAttribute(
      'href',
      '/forgot-password',
    );
  });

  it('shows the notice from location.state as a status line', () => {
    renderLogin({ notice: 'Your password was changed. Log in with your new password.' });
    expect(screen.getByRole('status')).toHaveTextContent(
      'Your password was changed. Log in with your new password.',
    );
  });

  it('shows no status line without a notice', () => {
    renderLogin();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});
