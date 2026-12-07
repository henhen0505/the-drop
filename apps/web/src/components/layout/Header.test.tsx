import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import { AuthContext, type AuthContextValue } from '../../store/auth-context';
import { Header } from './Header';

function authValue(signedIn: boolean): AuthContextValue {
  return {
    user: signedIn
      ? { id: 'u1', email: 'a@example.com', displayName: 'Ada', role: 'USER', avatarUrl: null }
      : null,
    isAuthenticated: signedIn,
    isLoading: false,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    canSignIn: !signedIn,
    updateUser: vi.fn(),
    logoutPending: false,
    logoutFailed: false,
    retryLogout: vi.fn(),
    loginWithGoogle: vi.fn(),
  };
}

function renderHeader(signedIn: boolean) {
  render(
    <MemoryRouter>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <AuthContext.Provider value={authValue(signedIn)}>
          <Header />
        </AuthContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('Header', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    apiMock.onGet('/notifications').reply(200, { data: [], cursor: null, unreadCount: 0 });
  });

  afterEach(() => {
    apiMock.restore();
  });

  it.each([
    ['signed out', false],
    ['signed in', true],
  ])('links the guides in the nav when %s', (_label, signedIn) => {
    renderHeader(signedIn);
    expect(screen.getByRole('link', { name: 'Guides' })).toHaveAttribute('href', '/guides');
  });
});
