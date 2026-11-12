import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import AdminArtists from './AdminArtists';

const artistFixture = {
  id: 'a1',
  name: 'Rezz',
  slug: 'rezz',
  imageUrl: null,
  spotifyId: '4Z8W4fKeB5YxbusRsdQVPb',
  primarySource: 'ADMIN',
  confidence: 'ADMIN_VERIFIED',
  followerCount: 3,
  eventCount: 2,
  lockedFields: ['name'],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.123456Z',
};

describe('AdminArtists', () => {
  let apiMock: MockAdapter;
  let queryClient: QueryClient;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderPage() {
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <AdminArtists />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  async function openDeleteDialog() {
    renderPage();
    await screen.findByText('Rezz');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    return await screen.findByRole('dialog');
  }

  it('lists artists with admin-owned fields from lockedFields only', async () => {
    apiMock.onGet('/admin/artists').reply(200, { data: [artistFixture], cursor: null });
    renderPage();

    await screen.findByText('Rezz');
    const row = screen.getByRole('row', { name: /Rezz/ });
    expect(within(row).getByText('Name')).toBeInTheDocument();
    expect(within(row).queryByText('Bio')).toBeNull();
  });

  it('filters by confidence and Spotify link', async () => {
    apiMock.onGet('/admin/artists').reply(200, { data: [], cursor: null });
    renderPage();
    await screen.findByText('No artists found');

    fireEvent.change(screen.getByLabelText('Confidence'), { target: { value: 'UNVERIFIED' } });
    fireEvent.change(screen.getByLabelText('Spotify'), { target: { value: 'false' } });

    await waitFor(() =>
      expect(apiMock.history.get.at(-1)?.params).toMatchObject({
        confidence: 'UNVERIFIED',
        hasSpotify: false,
      }),
    );
  });

  it('does not fire the delete request until the dialog is confirmed', async () => {
    apiMock.onGet('/admin/artists').reply(200, { data: [artistFixture], cursor: null });
    apiMock.onDelete('/admin/artists/a1').reply(204);
    const dialog = await openDeleteDialog();

    expect(apiMock.history.delete).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(apiMock.history.delete).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows "Referenced by N events / M followers" on a 409', async () => {
    apiMock.onGet('/admin/artists').reply(200, { data: [artistFixture], cursor: null });
    apiMock.onDelete('/admin/artists/a1').reply(409, {
      error: {
        code: 'CONFLICT',
        message: 'This artist is still referenced',
        details: { eventCount: 2, followerCount: 1 },
      },
    });
    const dialog = await openDeleteDialog();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('referenced by 2 events / 1 follower');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('keeps the dialog open when Cancel lands in the same tick as Confirm', async () => {
    apiMock.onGet('/admin/artists').reply(200, { data: [artistFixture], cursor: null });
    apiMock.onDelete('/admin/artists/a1').reply(204);
    const dialog = await openDeleteDialog();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiMock.history.delete).toHaveLength(1);
  });

  it('sends one delete for a double-click on Confirm', async () => {
    apiMock.onGet('/admin/artists').reply(200, { data: [artistFixture], cursor: null });
    apiMock.onDelete('/admin/artists/a1').reply(204);
    const dialog = await openDeleteDialog();

    const confirm = within(dialog).getByRole('button', { name: 'Delete' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiMock.history.delete).toHaveLength(1);
  });

  it('releases the guard after a fast failure so the next delete works', async () => {
    apiMock.onGet('/admin/artists').reply(200, { data: [artistFixture], cursor: null });
    apiMock
      .onDelete('/admin/artists/a1')
      .replyOnce(409, {
        error: {
          code: 'CONFLICT',
          message: 'referenced',
          details: { eventCount: 1, followerCount: 0 },
        },
      })
      .onDelete('/admin/artists/a1')
      .reply(204);
    const dialog = await openDeleteDialog();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await screen.findByRole('alert');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }),
    );

    await waitFor(() => expect(apiMock.history.delete).toHaveLength(2));
  });
});
