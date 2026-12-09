import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import MockAdapter from 'axios-mock-adapter';
import type { UserRole } from '@the-drop/types';
import { apiClient } from '../services/api';
import { AuthContext, type AuthContextValue } from '../store/auth-context';
import Profile from './Profile';

describe('Profile reports link', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderAs(role: UserRole) {
    const auth: AuthContextValue = {
      user: { id: 'u1', email: 'a@example.com', displayName: 'Ada', role, avatarUrl: null },
      isAuthenticated: true,
      isLoading: false,
      login: vi.fn(),
      register: vi.fn(),
      logout: vi.fn(),
      canSignIn: false,
      updateUser: vi.fn(),
      logoutPending: false,
      logoutFailed: false,
      retryLogout: vi.fn(),
      loginWithGoogle: vi.fn(),
    };
    render(
      <MemoryRouter>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <AuthContext.Provider value={auth}>
            <Profile />
          </AuthContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  it.each(['USER', 'PROMOTER'] as const)('links My reports for %s', (role) => {
    renderAs(role);
    expect(screen.getByRole('link', { name: 'My reports' })).toHaveAttribute('href', '/my-reports');
  });

  it('hides the My reports link for ADMIN', () => {
    renderAs('ADMIN');
    expect(screen.queryByRole('link', { name: 'My reports' })).not.toBeInTheDocument();
  });
});

describe('RW-7: Sign in on another device', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderProfile() {
    const auth: AuthContextValue = {
      user: { id: 'u1', email: 'a@example.com', displayName: 'Ada', role: 'USER', avatarUrl: null },
      isAuthenticated: true,
      isLoading: false,
      login: vi.fn(),
      register: vi.fn(),
      logout: vi.fn(),
      canSignIn: false,
      updateUser: vi.fn(),
      logoutPending: false,
      logoutFailed: false,
      retryLogout: vi.fn(),
      loginWithGoogle: vi.fn(),
    };
    render(
      <MemoryRouter>
        <QueryClientProvider
          client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
        >
          <AuthContext.Provider value={auth}>
            <Profile />
          </AuthContext.Provider>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  const create = () =>
    fireEvent.click(screen.getByRole('button', { name: 'Create a sign-in code' }));

  it('shows the section with its button and posts to /auth/sign-in-codes', async () => {
    apiMock
      .onPost('/auth/sign-in-codes')
      .reply(201, { data: { code: 'ABCDE-FGHJK', expiresAt: '2026-12-08T22:00:00.000Z' } });
    renderProfile();
    expect(screen.getByRole('heading', { name: 'Sign in on another device' })).toBeInTheDocument();
    expect(screen.queryByText('ABCDE-FGHJK')).not.toBeInTheDocument();

    create();

    expect(await screen.findByText('ABCDE-FGHJK')).toBeInTheDocument();
    expect(apiMock.history.post.filter((r) => r.url === '/auth/sign-in-codes')).toHaveLength(1);
  });

  it('shows the formatted code, its expiry and the warning copy', async () => {
    apiMock
      .onPost('/auth/sign-in-codes')
      .reply(201, { data: { code: 'ABCDE-FGHJK', expiresAt: '2026-12-08T22:00:00.000Z' } });
    renderProfile();

    create();

    expect(await screen.findByText('ABCDE-FGHJK')).toBeInTheDocument();
    const time = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(
      new Date('2026-12-08T22:00:00.000Z'),
    );
    expect(screen.getByText(`Expires at ${time}.`)).toBeInTheDocument();
    expect(
      screen.getByText(
        'Enter this code on the device you want to sign in on. Never read or send this code to anyone. The Drop staff will never ask for it.',
      ),
    ).toBeInTheDocument();
  });

  it('a 409 shows the Google message, and a 429 shows the server message', async () => {
    const google = "This account signs in with Google, so it doesn't use sign-in codes.";
    const budget =
      'This account already added 2 new devices in the last 24 hours. Try again later.';
    apiMock
      .onPost('/auth/sign-in-codes')
      .replyOnce(409, { error: { code: 'CONFLICT', message: google } })
      .onPost('/auth/sign-in-codes')
      .replyOnce(429, { error: { code: 'RATE_LIMITED', message: budget } });
    renderProfile();

    create();
    expect(await screen.findByText(google)).toBeInTheDocument();

    create();
    expect(await screen.findByText(budget)).toBeInTheDocument();
    expect(screen.queryByText(google)).not.toBeInTheDocument();
  });

  it('any other failure shows a generic message and no code', async () => {
    apiMock.onPost('/auth/sign-in-codes').reply(503, { error: { code: 'X', message: 'down' } });
    renderProfile();

    create();

    expect(await screen.findByText(/Couldn't create a sign-in code/)).toBeInTheDocument();
  });
});
