import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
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
