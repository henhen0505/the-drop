import { useEffect } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ApiRequestError } from '../services/api';
import { AuthContext, type AuthContextValue } from '../store/auth-context';
import Register from './Register';

// Plan check A9: Register redirects away only when authenticated and no sign-in of its own is in
// flight; its own successful sign-up goes to /welcome.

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

const restoring = { isLoading: true, canSignIn: false };
const signedInAsAda = { user: ADA, isAuthenticated: true, canSignIn: false };

function renderRegister(initial: AuthContextValue) {
  const visited: { pathname: string; state: unknown }[] = [];
  function Recorder() {
    const location = useLocation();
    useEffect(() => {
      visited.push({ pathname: location.pathname, state: location.state });
    }, [location]);
    return null;
  }
  const tree = (value: AuthContextValue) => (
    <MemoryRouter
      initialEntries={[{ pathname: '/register', state: { from: { pathname: '/submit' } } }]}
    >
      <AuthContext.Provider value={value}>
        <Recorder />
        <Routes>
          <Route path="/register" element={<Register />} />
          <Route path="*" element={<p>elsewhere</p>} />
        </Routes>
      </AuthContext.Provider>
    </MemoryRouter>
  );
  const view = render(tree(initial));
  return {
    visited,
    paths: () => visited.map((v) => v.pathname),
    rerender: (value: AuthContextValue) => view.rerender(tree(value)),
  };
}

function fillAndSubmit() {
  fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Bo' } });
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'bo@x.com' } });
  fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password1' } });
  fireEvent.submit(screen.getByRole('button', { name: 'Create account' }).closest('form')!);
}

describe('Register sign-in guard', () => {
  it('T-REG-1: is disabled and submits nothing while the session restore runs', async () => {
    const auth = authValue(restoring);
    renderRegister(auth);

    expect(screen.getByRole('button', { name: 'Create account' })).toBeDisabled();
    fillAndSubmit();
    await act(async () => undefined);
    expect(auth.register).not.toHaveBeenCalled();
  });

  it('T-REG-1: redirects to / once the restore finds a signed-in user', () => {
    const auth = authValue(restoring);
    const page = renderRegister(auth);
    page.rerender(authValue({ ...signedInAsAda, register: auth.register }));

    expect(page.paths().at(-1)).toBe('/');
    expect(auth.register).not.toHaveBeenCalled();
  });

  it('T-REG-2: its own sign-up lands on /welcome with from, never on /', async () => {
    let finish: () => void = () => undefined;
    const register = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const page = renderRegister(authValue({ register }));
    fillAndSubmit();
    expect(register).toHaveBeenCalledTimes(1);

    // The provider commits the new user before register() resolves.
    page.rerender(authValue({ ...signedInAsAda, register }));
    expect(page.paths().at(-1)).toBe('/register');

    await act(async () => finish());

    expect(page.visited.at(-1)).toEqual({
      pathname: '/welcome',
      state: { from: { pathname: '/submit' } },
    });
    expect(page.paths()).not.toContain('/');
  });

  it('T-REG-3: a rejected sign-up shows the error and stays put', async () => {
    const register = vi.fn(() =>
      Promise.reject(
        new ApiRequestError(
          { error: { code: 'CONFLICT', message: 'Email already registered' } },
          409,
        ),
      ),
    );
    const page = renderRegister(authValue({ register }));
    fillAndSubmit();
    await act(async () => undefined);

    expect(screen.getByText('An account with this email already exists.')).toBeInTheDocument();
    expect(page.paths()).toEqual(['/register']);
  });
});
