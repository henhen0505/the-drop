import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../services/api';
import { AuthContext, type AuthContextValue } from '../store/auth-context';
import Home from './Home';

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

async function renderHome(signedIn: boolean) {
  render(
    <MemoryRouter>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <AuthContext.Provider value={authValue(signedIn)}>
          <Home />
        </AuthContext.Provider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  await screen.findByText('No upcoming events');
}

describe('Home', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    apiMock.onGet('/events').reply(200, { data: [], cursor: null });
    apiMock.onGet('/recommendations').reply(200, { data: [], cursor: null });
  });

  afterEach(() => {
    apiMock.restore();
  });

  it('links an anonymous visitor to the guides from the hero', async () => {
    await renderHome(false);
    expect(screen.getByRole('heading', { level: 1, name: 'Find your next rave' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'First rave? Start here' })).toHaveAttribute(
      'href',
      '/guides',
    );
  });

  it('shows no guides link to a signed-in user', async () => {
    await renderHome(true);
    expect(screen.getByRole('heading', { level: 1, name: 'Welcome back, Ada' })).toBeVisible();
    expect(screen.queryByRole('link', { name: /first rave/i })).not.toBeInTheDocument();
  });
});
