import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import AdminVenues from './AdminVenues';

const venueFixture = {
  id: 'v1',
  name: 'Brooklyn Mirage',
  slug: 'brooklyn-mirage',
  city: 'Brooklyn',
  state: 'NY',
  country: 'US',
  ticketmasterId: null,
  seatgeekId: null,
  latitude: null,
  longitude: null,
  timezone: 'America/New_York',
  primarySource: 'ADMIN',
  confidence: 'ADMIN_VERIFIED',
  eventCount: 2,
  lockedFields: ['name', 'timezone'],
  updatedAt: '2026-01-01T00:00:00.123456Z',
};

function conflictBody(details: unknown, message = 'This venue is still referenced') {
  return { error: { code: 'CONFLICT', message, details } };
}

describe('AdminVenues', () => {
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
          <AdminVenues />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  async function openDeleteDialog() {
    renderPage();
    await screen.findByText('Brooklyn Mirage');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    return await screen.findByRole('dialog');
  }

  it('lists venues, marking missing coordinates and admin-owned fields from lockedFields', async () => {
    apiMock.onGet('/admin/venues').reply(200, { data: [venueFixture], cursor: null });
    renderPage();

    await screen.findByText('Brooklyn Mirage');
    const row = screen.getByRole('row', { name: /Brooklyn Mirage/ });
    expect(within(row).getByText('Missing')).toBeInTheDocument();
    expect(within(row).getByText('Name, Timezone')).toBeInTheDocument();
    expect(within(row).getByText('Brooklyn, NY')).toBeInTheDocument();
  });

  it('filters by missing coordinates', async () => {
    apiMock.onGet('/admin/venues').reply(200, { data: [], cursor: null });
    renderPage();
    await screen.findByText('No venues found');
    expect(apiMock.history.get[0]?.params.missing).toBeUndefined();

    fireEvent.change(screen.getByLabelText('Missing data'), { target: { value: 'coordinates' } });

    await waitFor(() =>
      expect(apiMock.history.get.at(-1)?.params).toMatchObject({ missing: 'coordinates' }),
    );
  });

  it('filters by city, trimmed and lowercased', async () => {
    apiMock.onGet('/admin/venues').reply(200, { data: [], cursor: null });
    renderPage();
    await screen.findByText('No venues found');

    fireEvent.change(screen.getByLabelText('City'), { target: { value: ' Brooklyn ' } });

    await waitFor(() =>
      expect(apiMock.history.get.at(-1)?.params).toMatchObject({ city: 'brooklyn' }),
    );
  });

  it('does not fire the delete request until the dialog is confirmed', async () => {
    apiMock.onGet('/admin/venues').reply(200, { data: [venueFixture], cursor: null });
    apiMock.onDelete('/admin/venues/v1').reply(204);
    const dialog = await openDeleteDialog();

    expect(apiMock.history.delete).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(apiMock.history.delete).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('shows "referenced by N events / M submissions" on a 409', async () => {
    apiMock.onGet('/admin/venues').reply(200, { data: [venueFixture], cursor: null });
    apiMock
      .onDelete('/admin/venues/v1')
      .reply(409, conflictBody({ eventCount: 2, submissionCount: 1 }));
    const dialog = await openDeleteDialog();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('referenced by 2 events / 1 submission');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('asks to try again on the retryable 409', async () => {
    apiMock.onGet('/admin/venues').reply(200, { data: [venueFixture], cursor: null });
    apiMock
      .onDelete('/admin/venues/v1')
      .reply(409, conflictBody(undefined, 'Another change to the catalog is in progress; retry'));
    const dialog = await openDeleteDialog();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/try the delete again/i);
  });

  it('keeps the dialog open when Cancel lands in the same tick as Confirm', async () => {
    apiMock.onGet('/admin/venues').reply(200, { data: [venueFixture], cursor: null });
    apiMock.onDelete('/admin/venues/v1').reply(204);
    const dialog = await openDeleteDialog();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiMock.history.delete).toHaveLength(1);
  });

  it('sends one delete for a double-click on Confirm', async () => {
    apiMock.onGet('/admin/venues').reply(200, { data: [venueFixture], cursor: null });
    apiMock.onDelete('/admin/venues/v1').reply(204);
    const dialog = await openDeleteDialog();

    const confirm = within(dialog).getByRole('button', { name: 'Delete' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(apiMock.history.delete).toHaveLength(1);
  });

  it('releases the guard after a fast failure so the next delete works', async () => {
    apiMock.onGet('/admin/venues').reply(200, { data: [venueFixture], cursor: null });
    apiMock
      .onDelete('/admin/venues/v1')
      .replyOnce(409, conflictBody({ eventCount: 1, submissionCount: 0 }))
      .onDelete('/admin/venues/v1')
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
