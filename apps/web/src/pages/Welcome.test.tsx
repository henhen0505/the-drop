import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../services/api';
import { AuthContext, type AuthContextValue } from '../store/auth-context';
import Register from './Register';
import Welcome from './Welcome';

const GENRES = [
  {
    id: 'g-house',
    name: 'House',
    slug: 'house',
    children: [
      { id: 'g-deep', name: 'Deep House', slug: 'deep-house', children: [] },
      { id: 'g-tech', name: 'Tech House', slug: 'tech-house', children: [] },
    ],
  },
];

function LocationProbe() {
  const location = useLocation();
  return <p data-testid="location">{location.pathname}</p>;
}

function renderWelcome(state?: unknown) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <MemoryRouter initialEntries={[{ pathname: '/welcome', state }]}>
      <QueryClientProvider client={queryClient}>
        <Routes>
          <Route path="/welcome" element={<Welcome />} />
          <Route path="*" element={<LocationProbe />} />
        </Routes>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return queryClient;
}

describe('Welcome', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    apiMock.onGet('/genres').reply(200, { data: GENRES });
    apiMock.onGet('/users/me/genre-preferences').reply(200, { data: [] });
  });

  afterEach(() => {
    apiMock.restore();
  });

  it('shows a spinner, then the genre picker', async () => {
    renderWelcome();
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument();
    expect(await screen.findByRole('checkbox', { name: 'Deep House' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Set your city in Profile' })).toHaveAttribute(
      'href',
      '/profile',
    );
  });

  it('links first-timers to the guides', async () => {
    renderWelcome();
    await screen.findByRole('checkbox', { name: 'Deep House' });
    expect(screen.getByRole('link', { name: 'First rave? Read the guides' })).toHaveAttribute(
      'href',
      '/guides',
    );
  });

  it('saves the selection with a PUT, then navigates home', async () => {
    apiMock.onPut('/users/me/genre-preferences').reply(200, { data: [] });
    renderWelcome();

    fireEvent.click(await screen.findByRole('checkbox', { name: 'Deep House' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }));

    expect(await screen.findByTestId('location')).toHaveTextContent(/^\/$/);
    expect(apiMock.history.put).toHaveLength(1);
    expect(JSON.parse(apiMock.history.put[0]?.data)).toEqual({ genreIds: ['g-deep'] });
  });

  it('does not navigate when the save fails', async () => {
    apiMock.onPut('/users/me/genre-preferences').reply(500, {
      error: { code: 'INTERNAL', message: 'boom' },
    });
    renderWelcome();

    await screen.findByRole('checkbox', { name: 'Deep House' });
    fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }));

    expect(
      await screen.findByText("Couldn't save genre preferences. Try again."),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('location')).not.toBeInTheDocument();
  });

  it('skips without saving', async () => {
    renderWelcome();
    fireEvent.click(await screen.findByRole('button', { name: 'Skip for now' }));

    expect(await screen.findByTestId('location')).toHaveTextContent(/^\/$/);
    expect(apiMock.history.put).toHaveLength(0);
  });

  it('keeps Save disabled until saved preferences load, so it never clears them', async () => {
    apiMock.resetHandlers();
    apiMock.onGet('/genres').reply(200, { data: GENRES });
    apiMock.onGet('/users/me/genre-preferences').reply(() => new Promise(() => {}));
    const queryClient = renderWelcome();

    await waitFor(() => expect(queryClient.getQueryData(['genres'])).toBeDefined());
    expect(screen.getByRole('button', { name: 'Save and continue' })).toBeDisabled();
  });

  it('honors from on skip', async () => {
    renderWelcome({ from: { pathname: '/events/summer-bass-fest' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Skip for now' }));

    expect(await screen.findByTestId('location')).toHaveTextContent('/events/summer-bass-fest');
  });

  it('honors from on save', async () => {
    apiMock.onPut('/users/me/genre-preferences').reply(200, { data: [] });
    renderWelcome({ from: { pathname: '/submit' } });
    await screen.findByRole('checkbox', { name: 'Deep House' });
    fireEvent.click(screen.getByRole('button', { name: 'Save and continue' }));

    expect(await screen.findByTestId('location')).toHaveTextContent('/submit');
  });
});

describe('Register -> Welcome', () => {
  function renderRegister(state?: unknown) {
    const auth: AuthContextValue = {
      user: null,
      isAuthenticated: false,
      isLoading: false,
      login: vi.fn(),
      register: vi.fn().mockResolvedValue(undefined),
      logout: vi.fn(),
      canSignIn: true,
      updateUser: vi.fn(),
      logoutPending: false,
      logoutFailed: false,
      retryLogout: vi.fn(),
      loginWithGoogle: vi.fn(),
    };
    render(
      <MemoryRouter initialEntries={[{ pathname: '/register', state }]}>
        <AuthContext.Provider value={auth}>
          <Routes>
            <Route path="/register" element={<Register />} />
            <Route path="/welcome" element={<WelcomeProbe />} />
          </Routes>
        </AuthContext.Provider>
      </MemoryRouter>,
    );
    fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'Ada' } });
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'ada@example.com' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
  }

  function WelcomeProbe() {
    const location = useLocation();
    const from = (location.state as { from?: { pathname: string } } | null)?.from?.pathname;
    return <p data-testid="welcome">{`welcome from ${from ?? 'nowhere'}`}</p>;
  }

  it('lands on /welcome after registering', async () => {
    renderRegister();
    await waitFor(() =>
      expect(screen.getByTestId('welcome')).toHaveTextContent('welcome from nowhere'),
    );
  });

  it('forwards from to /welcome', async () => {
    renderRegister({ from: { pathname: '/submit' } });
    await waitFor(() =>
      expect(screen.getByTestId('welcome')).toHaveTextContent('welcome from /submit'),
    );
  });
});
