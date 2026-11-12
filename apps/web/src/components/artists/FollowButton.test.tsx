import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import { FollowButton } from './FollowButton';

vi.mock('../../hooks/useAuth', () => ({ useAuth: () => ({ isAuthenticated: true }) }));

describe('FollowButton', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderButton(isFollowed = false) {
    render(
      <MemoryRouter>
        <QueryClientProvider client={new QueryClient()}>
          <FollowButton artistId="a1" slug="rezz" isFollowed={isFollowed} followerCount={3} />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  it('asks the user to try again on the retryable 409', async () => {
    apiMock.onPost('/artists/a1/follow').reply(409, {
      error: { code: 'CONFLICT', message: 'Another change to this artist is in progress; retry' },
    });
    renderButton();

    fireEvent.click(screen.getByRole('button', { name: 'Follow' }));

    await screen.findByText('Busy right now. Try again in a moment.');
  });

  it('keeps the generic message for a non-retryable failure', async () => {
    apiMock.onPost('/artists/a1/follow').reply(409, {
      error: { code: 'CONFLICT', message: 'Already following this artist' },
    });
    renderButton();

    fireEvent.click(screen.getByRole('button', { name: 'Follow' }));

    await screen.findByText("Couldn't save. Try again.");
  });

  it('asks the user to try again on the retryable 409 from unfollow', async () => {
    apiMock.onDelete('/artists/a1/follow').reply(409, {
      error: { code: 'CONFLICT', message: 'Another change to this artist is in progress; retry' },
    });
    renderButton(true);

    fireEvent.click(screen.getByRole('button', { name: 'Following' }));

    await screen.findByText('Busy right now. Try again in a moment.');
  });

  it('clears an earlier failed follow once a later unfollow succeeds', async () => {
    apiMock.onPost('/artists/a1/follow').reply(500, { error: { message: 'down' } });
    apiMock.onDelete('/artists/a1/follow').reply(204);
    const queryClient = new QueryClient();
    const ui = (isFollowed: boolean) => (
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <FollowButton artistId="a1" slug="rezz" isFollowed={isFollowed} followerCount={3} />
        </QueryClientProvider>
      </MemoryRouter>
    );
    const { rerender } = render(ui(false));

    fireEvent.click(screen.getByRole('button', { name: 'Follow' }));
    await screen.findByText("Couldn't save. Try again.");

    // The follow state flips from elsewhere (another tab), then the user unfollows.
    rerender(ui(true));
    // submittedAt has millisecond resolution; keep the two actions in different milliseconds.
    await new Promise((resolve) => setTimeout(resolve, 5));
    fireEvent.click(screen.getByRole('button', { name: 'Following' }));

    await waitFor(() => expect(apiMock.history.delete).toHaveLength(1));
    await waitFor(() => expect(screen.queryByText("Couldn't save. Try again.")).toBeNull());
  });
});
