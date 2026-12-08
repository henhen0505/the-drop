import { useEffect } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigationType } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import MockAdapter from 'axios-mock-adapter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../services/api';
import { AuthContext, type AuthContextValue } from '../store/auth-context';
import ResetPassword from './ResetPassword';

const ADA = {
  id: 'a',
  email: 'a@x.com',
  displayName: 'Ada',
  role: 'USER' as const,
  avatarUrl: null,
};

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

describe('ResetPassword', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderAt(url: string, auth: AuthContextValue = authValue()) {
    const visited: {
      pathname: string;
      search: string;
      hash: string;
      state: unknown;
      type: string;
    }[] = [];
    function Recorder() {
      const location = useLocation();
      const type = useNavigationType();
      useEffect(() => {
        visited.push({
          pathname: location.pathname,
          search: location.search,
          hash: location.hash,
          state: location.state,
          type,
        });
      }, [location, type]);
      return null;
    }
    render(
      <MemoryRouter initialEntries={[url]}>
        <AuthContext.Provider value={auth}>
          <Recorder />
          <Routes>
            <Route path="/reset-password" element={<ResetPassword />} />
            <Route path="/login" element={<p>login page</p>} />
            <Route path="*" element={<p>elsewhere</p>} />
          </Routes>
        </AuthContext.Provider>
      </MemoryRouter>,
    );
    return visited;
  }

  async function submit(newPassword: string, confirm = newPassword) {
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: newPassword } });
    fireEvent.change(screen.getByLabelText('Confirm password'), { target: { value: confirm } });
    fireEvent.submit(screen.getByRole('button', { name: /reset password/i }).closest('form')!);
    await act(async () => undefined);
  }

  const posts = () => apiMock.history.post;

  it('strips the token from the router location after mount but still sends it (W1)', async () => {
    apiMock.onPost('/auth/reset-password').reply(200, { data: { message: 'ok' } });
    const visited = renderAt('/reset-password#token=secret-token');

    const last = visited.at(-1)!;
    expect(last.pathname).toBe('/reset-password');
    expect(last.search).toBe('');
    expect(last.hash).toBe('');
    // A replace, so the token isn't left in a history entry.
    expect(last.type).toBe('REPLACE');

    await submit('password1');
    expect(JSON.parse(posts()[0]!.data as string)).toEqual({
      token: 'secret-token',
      newPassword: 'password1',
    });
  });

  it('treats a ?token= link as incomplete, posts nothing, and still strips the URL (W2)', async () => {
    const visited = renderAt('/reset-password?token=secret-token');

    expect(
      screen.getByText('This reset link is incomplete. Request a new one.'),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText('New password')).not.toBeInTheDocument();
    expect(posts()).toHaveLength(0);
    const last = visited.at(-1)!;
    expect(last.search).toBe('');
    expect(last.type).toBe('REPLACE');
  });

  it.each(['/reset-password', '/reset-password#token=', '/reset-password#'])(
    'shows the incomplete-link state and no form for %s (W3)',
    (url) => {
      renderAt(url);

      expect(
        screen.getByText('This reset link is incomplete. Request a new one.'),
      ).toBeInTheDocument();
      expect(screen.queryByLabelText('New password')).not.toBeInTheDocument();
      expect(screen.getByRole('link', { name: /request a new link/i })).toHaveAttribute(
        'href',
        '/forgot-password',
      );
    },
  );

  it.each([
    ['too short', 'short12', 'short12', 'Password must be between 8 and 72 characters.'],
    ['too long', 'x'.repeat(73), 'x'.repeat(73), 'Password must be between 8 and 72 characters.'],
    ['mismatched', 'password1', 'password2', 'Passwords do not match.'],
  ])(
    'a %s password shows its inline error and sends nothing',
    async (_name, pw, confirm, message) => {
      renderAt('/reset-password#token=t');
      await submit(pw, confirm);

      expect(screen.getByText(message)).toBeInTheDocument();
      expect(screen.getAllByText(/password/i, { selector: 'p' })).toHaveLength(1);
      expect(posts()).toHaveLength(0);
    },
  );

  it('a 200 goes to /login with the notice and does not log out when signed out', async () => {
    apiMock.onPost('/auth/reset-password').reply(200, { data: { message: 'ok' } });
    const auth = authValue();
    const visited = renderAt('/reset-password#token=t', auth);
    await submit('password1');

    expect(visited.at(-1)).toEqual({
      pathname: '/login',
      search: '',
      hash: '',
      type: 'REPLACE',
      state: { notice: 'Your password was changed. Log in with your new password.' },
    });
    expect(auth.logout).not.toHaveBeenCalled();
  });

  it('a 200 logs the signed-in tab out before going to /login', async () => {
    apiMock.onPost('/auth/reset-password').reply(200, { data: { message: 'ok' } });
    const auth = authValue({ user: ADA, isAuthenticated: true, canSignIn: false });
    const visited = renderAt('/reset-password#token=t', auth);
    await submit('password1');

    expect(auth.logout).toHaveBeenCalledTimes(1);
    expect(visited.at(-1)!.pathname).toBe('/login');
  });

  it.each([
    ['a string', 'ok'],
    ['an HTML page', '<!doctype html><html></html>'],
    ['JSON without a message', { data: {} }],
  ])('a 200 with %s body is not a reset: generic error, form kept, no logout', async (_n, body) => {
    apiMock.onPost('/auth/reset-password').reply(200, body);
    const auth = authValue({ user: ADA, isAuthenticated: true, canSignIn: false });
    const visited = renderAt('/reset-password#token=t', auth);
    await submit('password1');

    expect(screen.getByText('Something went wrong. Please try again.')).toBeInTheDocument();
    expect(screen.getByLabelText('New password')).toBeInTheDocument();
    expect(auth.logout).not.toHaveBeenCalled();
    expect(visited.at(-1)!.pathname).toBe('/reset-password');
  });

  it('is disabled and submits nothing while the session restore runs', async () => {
    renderAt('/reset-password#token=t', authValue({ isLoading: true, canSignIn: false }));
    expect(screen.getByRole('button', { name: /reset password/i })).toBeDisabled();
    await submit('password1');
    expect(posts()).toHaveLength(0);
  });

  it('a 400 shows the invalid-link state and removes the form', async () => {
    apiMock
      .onPost('/auth/reset-password')
      .reply(400, { error: { code: 'BAD_REQUEST', message: 'Invalid or expired reset token' } });
    renderAt('/reset-password#token=t');
    await submit('password1');

    expect(screen.getByText('This reset link is invalid or has expired.')).toBeInTheDocument();
    expect(screen.queryByLabelText('New password')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /request a new link/i })).toHaveAttribute(
      'href',
      '/forgot-password',
    );
  });

  it('a 429 shows the server message and keeps the form', async () => {
    apiMock
      .onPost('/auth/reset-password')
      .reply(429, { error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
    renderAt('/reset-password#token=t');
    await submit('password1');

    expect(screen.getByText('Too many requests')).toBeInTheDocument();
    expect(screen.getByLabelText('New password')).toBeInTheDocument();
  });

  it('a network error keeps the form and the token for a retry', async () => {
    apiMock.onPost('/auth/reset-password').networkError();
    renderAt('/reset-password#token=keep-me');
    await submit('password1');

    expect(screen.getByText('Something went wrong. Please try again.')).toBeInTheDocument();
    expect(screen.getByLabelText('New password')).toBeInTheDocument();

    apiMock.reset();
    apiMock.onPost('/auth/reset-password').reply(200, { data: { message: 'ok' } });
    await submit('password1');
    expect(JSON.parse(posts()[0]!.data as string).token).toBe('keep-me');
  });

  it('disables the button while the request is in flight', async () => {
    apiMock.onPost('/auth/reset-password').reply(() => new Promise(() => undefined));
    renderAt('/reset-password#token=t');
    await submit('password1');

    expect(screen.getByRole('button')).toBeDisabled();
  });
});
