import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import type { UserRole } from '@the-drop/types';
import { apiClient } from '../../services/api';
import { AuthContext, type AuthContextValue } from '../../store/auth-context';
import { ReportListingButton } from './ReportListingButton';

const EVENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function authValue(role: UserRole | null): AuthContextValue {
  return {
    user: role
      ? { id: 'u1', email: 'a@example.com', displayName: 'Ada', role, avatarUrl: null }
      : null,
    isAuthenticated: role !== null,
    isLoading: false,
    login: vi.fn(),
    register: vi.fn(),
    logout: vi.fn(),
    canSignIn: role === null,
    updateUser: vi.fn(),
    logoutPending: false,
    logoutFailed: false,
    retryLogout: vi.fn(),
    loginWithGoogle: vi.fn(),
  };
}

describe('ReportListingButton', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    apiMock.onGet('/users/me/reports').reply(200, { data: [], cursor: null });
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderButton(role: UserRole | null) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={queryClient}>
        <AuthContext.Provider value={authValue(role)}>
          <ReportListingButton eventId={EVENT_ID} />
        </AuthContext.Provider>
      </QueryClientProvider>,
    );
  }

  it.each([null, 'ADMIN'] as const)('is hidden for %s', (role) => {
    renderButton(role);
    expect(screen.queryByRole('button', { name: 'Report listing' })).not.toBeInTheDocument();
  });

  it.each(['USER', 'PROMOTER'] as const)('is shown for %s and opens the dialog', async (role) => {
    renderButton(role);
    fireEvent.click(screen.getByRole('button', { name: 'Report listing' }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });
});
