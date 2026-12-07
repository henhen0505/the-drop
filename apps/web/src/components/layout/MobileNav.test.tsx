import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AuthContext, type AuthContextValue } from '../../store/auth-context';
import { MobileNav } from './MobileNav';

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

function renderMobileNav(signedIn: boolean) {
  render(
    <MemoryRouter>
      <AuthContext.Provider value={authValue(signedIn)}>
        <MobileNav isOpen onClose={vi.fn()} />
      </AuthContext.Provider>
    </MemoryRouter>,
  );
}

describe('MobileNav', () => {
  it.each([
    ['signed out', false],
    ['signed in', true],
  ])('links the guides right after Discover when %s', (_label, signedIn) => {
    renderMobileNav(signedIn);
    const links = within(screen.getByRole('navigation')).getAllByRole('link');
    expect(links.slice(0, 3).map((link) => link.textContent)).toEqual([
      'Home',
      'Discover',
      'Guides',
    ]);
    expect(screen.getByRole('link', { name: 'Guides' })).toHaveAttribute('href', '/guides');
  });
});
