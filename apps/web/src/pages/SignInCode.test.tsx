import { useEffect } from 'react';
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
  useNavigationType,
} from 'react-router-dom';
import { act, fireEvent, render, screen } from '@testing-library/react';
import MockAdapter from 'axios-mock-adapter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiClient } from '../services/api';
import { AuthContext, type AuthContextValue } from '../store/auth-context';
import Login from './Login';
import SignInCode from './SignInCode';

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

interface Visit {
  pathname: string;
  search: string;
  hash: string;
  state: unknown;
  type: string;
}

describe('SignInCode', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderAt(url: string, auth: AuthContextValue = authValue()) {
    const visited: Visit[] = [];
    let back: () => void = () => undefined;
    function Recorder() {
      const location = useLocation();
      const type = useNavigationType();
      const navigate = useNavigate();
      back = () => navigate(-1);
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
            <Route path="/sign-in-code" element={<SignInCode />} />
            <Route path="/login" element={<Login />} />
            <Route path="*" element={<p>elsewhere</p>} />
          </Routes>
        </AuthContext.Provider>
      </MemoryRouter>,
    );
    return { visited, back: () => act(() => back()) };
  }

  async function submit(email = 'b@x.com', code = 'abcde-fghjk') {
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: email } });
    fireEvent.change(screen.getByLabelText('Sign-in code'), { target: { value: code } });
    fireEvent.submit(screen.getByRole('button', { name: 'Use code' }).closest('form')!);
    await act(async () => undefined);
  }

  const posts = () => apiMock.history.post;

  it('has its heading and the copy that says what a code does and does not do', () => {
    renderAt('/sign-in-code');

    expect(screen.getByRole('heading', { name: 'Use a sign-in code' })).toBeInTheDocument();
    expect(
      screen.getByText(/This doesn't sign you in: you'll still enter your password\./),
    ).toBeInTheDocument();
    expect(screen.getByText(/The Drop staff will never ask you for a code\./)).toBeInTheDocument();
  });

  it('RW-3: the #code= value prefills the field, and the fragment is replaced out of the URL', async () => {
    const { visited, back } = renderAt('/sign-in-code#code=ABCDEFGHJK');

    expect(screen.getByLabelText('Sign-in code')).toHaveValue('ABCDEFGHJK');
    const last = visited.at(-1)!;
    expect(last.pathname).toBe('/sign-in-code');
    expect(last.search).toBe('');
    expect(last.hash).toBe('');
    expect(last.type).toBe('REPLACE');

    // A replace leaves no history entry that still holds the code: going back stays out of it.
    back();
    expect(visited.slice(1).every((v) => v.hash === '' && !v.search)).toBe(true);
    expect(screen.getByLabelText('Sign-in code')).toHaveValue('ABCDEFGHJK');
  });

  it('a page without a fragment starts with an empty code field', () => {
    renderAt('/sign-in-code');
    expect(screen.getByLabelText('Sign-in code')).toHaveValue('');
  });

  it('posts the email and the code to /auth/device-enrolment', async () => {
    apiMock.onPost('/auth/device-enrolment').reply(200, { data: { message: 'ok' } });
    renderAt('/sign-in-code');

    await submit('b@x.com', 'abcde-fghjk');

    expect(JSON.parse(posts()[0]!.data as string)).toEqual({
      email: 'b@x.com',
      code: 'abcde-fghjk',
    });
  });

  it('RW-4: success while signed out goes to /login with the email and the notice, and Login prefills it', async () => {
    apiMock.onPost('/auth/device-enrolment').reply(200, { data: { message: 'ok' } });
    const { visited } = renderAt('/sign-in-code');

    await submit('b@x.com');

    const last = visited.at(-1)!;
    expect(last.pathname).toBe('/login');
    expect(last.type).toBe('REPLACE');
    expect(last.state).toEqual({
      email: 'b@x.com',
      notice: 'Code accepted. This browser can now sign in to b@x.com. Enter your password.',
    });
    expect(screen.getByLabelText('Email')).toHaveValue('b@x.com');
    expect(screen.getByRole('status')).toHaveTextContent(
      'Code accepted. This browser can now sign in to b@x.com. Enter your password.',
    );
  });

  it('RW-4: success while signed in shows the notice in place, with a link to /login and no navigation', async () => {
    apiMock.onPost('/auth/device-enrolment').reply(200, { data: { message: 'ok' } });
    const { visited } = renderAt(
      '/sign-in-code',
      authValue({ user: ADA, isAuthenticated: true, canSignIn: false }),
    );
    const before = visited.length;

    await submit('b@x.com');

    expect(visited).toHaveLength(before);
    expect(visited.at(-1)!.pathname).toBe('/sign-in-code');
    expect(screen.getByRole('status')).toHaveTextContent(
      'Code accepted. This browser can now sign in to b@x.com. Enter your password.',
    );
    expect(screen.getByRole('link', { name: /log in/i })).toHaveAttribute('href', '/login');
  });

  it('success while the session restore is running also stays in place', async () => {
    apiMock.onPost('/auth/device-enrolment').reply(200, { data: { message: 'ok' } });
    const { visited } = renderAt('/sign-in-code', authValue({ isLoading: true, canSignIn: false }));

    await submit('b@x.com');

    expect(visited.at(-1)!.pathname).toBe('/sign-in-code');
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('RW-5: a 400 shows the invalid-code text and the form stays usable', async () => {
    apiMock
      .onPost('/auth/device-enrolment')
      .reply(400, { error: { code: 'VALIDATION_ERROR', message: 'Invalid or expired code' } });
    renderAt('/sign-in-code');

    await submit('b@x.com', 'wrong');

    expect(
      screen.getByText('That code is invalid or has expired. Ask for a new one.'),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Use code' })).toBeEnabled();
    expect(screen.getByLabelText('Email')).toHaveValue('b@x.com');
    expect(screen.getByLabelText('Sign-in code')).toHaveValue('wrong');
  });

  it('RW-5: a 429 shows the server message', async () => {
    const message = 'Too many failed attempts, please try again later.';
    apiMock
      .onPost('/auth/device-enrolment')
      .reply(429, { error: { code: 'RATE_LIMITED', message } });
    renderAt('/sign-in-code');

    await submit();

    expect(screen.getByText(message)).toBeInTheDocument();
  });

  it('RW-5: anything else shows the generic text', async () => {
    apiMock.onPost('/auth/device-enrolment').reply(503, { error: { code: 'X', message: 'down' } });
    renderAt('/sign-in-code');

    await submit();

    expect(screen.getByText('Something went wrong. Please try again.')).toBeInTheDocument();
  });

  it('a 200 without the API envelope is not an accepted code', async () => {
    apiMock.onPost('/auth/device-enrolment').reply(200, '<!doctype html><html></html>');
    const { visited } = renderAt('/sign-in-code');

    await submit();

    expect(screen.getByText('Something went wrong. Please try again.')).toBeInTheDocument();
    expect(visited.at(-1)!.pathname).toBe('/sign-in-code');
  });
});
