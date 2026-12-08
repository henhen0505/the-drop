import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import AdminEvents from './AdminEvents';

const eventFixture = {
  id: 'e1',
  title: 'Summer Bass Fest',
  slug: 'summer-bass-fest',
  startsAt: '2026-08-01T00:00:00.000Z',
  status: 'PUBLISHED',
  venue: null,
  artistCount: 2,
  primarySource: 'ADMIN',
  confidence: 'ADMIN_VERIFIED',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  sources: [],
};

describe('AdminEvents', () => {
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
          <AdminEvents />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  it('names the status filter for screen readers', async () => {
    apiMock.onGet('/admin/events').reply(200, { data: [eventFixture], cursor: null });
    renderPage();
    await screen.findByText('Summer Bass Fest');
    expect(screen.getByRole('combobox', { name: 'Filter by status' })).toBeInTheDocument();
  });

  it('does not fire the delete request until the confirm dialog is confirmed', async () => {
    apiMock.onGet('/admin/events').reply(200, { data: [eventFixture], cursor: null });
    apiMock.onDelete('/admin/events/e1').reply(204);

    renderPage();

    await screen.findByText('Summer Bass Fest');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/Delete "Summer Bass Fest"/)).toBeInTheDocument();
    expect(apiMock.history.delete).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(apiMock.history.delete).toHaveLength(1));
  });

  it('cancelling the confirm dialog never sends the delete request', async () => {
    apiMock.onGet('/admin/events').reply(200, { data: [eventFixture], cursor: null });
    apiMock.onDelete('/admin/events/e1').reply(204);

    renderPage();

    await screen.findByText('Summer Bass Fest');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(apiMock.history.delete).toHaveLength(0);
  });

  it('says a referenced draft cannot be deleted and stays unpublished', async () => {
    apiMock.onGet('/admin/events').reply(200, { data: [eventFixture], cursor: null });

    renderPage();

    await screen.findByText('Summer Bass Fest');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    const dialog = await screen.findByRole('dialog');
    expect(
      within(dialog).getByText(/ingestion records, submissions or reports still point at/),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(/can't be deleted and stays unpublished/)).toBeInTheDocument();
  });

  it('shows the server message when a referenced draft refuses deletion', async () => {
    apiMock.onGet('/admin/events').reply(200, { data: [eventFixture], cursor: null });
    apiMock.onDelete('/admin/events/e1').reply(409, {
      error: {
        code: 'CONFLICT',
        message:
          "This draft is linked to 0 ingestion records / 0 submissions / 2 reports, so it can't be deleted. It stays unpublished.",
        details: {
          reason: 'REFERENCED_DRAFT',
          ingestionCount: 0,
          submissionCount: 0,
          reportCount: 2,
        },
      },
    });

    renderPage();

    await screen.findByText('Summer Bass Fest');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    expect(
      await screen.findByText(/linked to 0 ingestion records .* 2 reports/),
    ).toBeInTheDocument();
  });
});
