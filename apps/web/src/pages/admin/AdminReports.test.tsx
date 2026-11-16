import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import AdminReports from './AdminReports';

const EVENT_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const EVENT_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const EVENT_C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const USER_ID = '11111111-1111-4111-8111-111111111111';

function item(id: string, overrides: Record<string, unknown> = {}) {
  return {
    event: {
      id,
      title: `Event ${id.slice(0, 1)}`,
      slug: 'e',
      status: 'PUBLISHED',
      startsAt: '2026-12-01T00:00:00.000Z',
      primarySource: 'ADMIN',
      venue: { id: 'v', name: 'The Venue', city: 'Reno' },
    },
    openCount: 3,
    distinctReporters: 2,
    reasonCounts: { SCAM: 1, WRONG_DATE_TIME: 2 },
    severe: true,
    oldestOpenAt: '2026-11-01T00:00:00.000Z',
    latestOpenAt: '2026-11-02T00:00:00.000Z',
    submitters: [{ id: USER_ID, displayName: '<b>Sam</b>', role: 'USER' }],
    ...overrides,
  };
}

describe('AdminReports', () => {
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
    return render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <AdminReports />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  it('shows each event with its counts, reasons, severity and submitters, as text', async () => {
    apiMock.onGet('/admin/reports/queue').reply(200, { data: [item(EVENT_A)], cursor: null });
    renderPage();

    const link = await screen.findByRole('link', { name: 'Event a' });
    expect(link).toHaveAttribute('href', `/admin/reports/${EVENT_A}`);
    expect(screen.getByText(/3 open reports from 2 reporters/)).toBeInTheDocument();
    expect(screen.getByText('Scam: 1')).toBeInTheDocument();
    expect(screen.getByText('Wrong date or time: 2')).toBeInTheDocument();
    expect(screen.getByText('Severe')).toBeInTheDocument();
    expect(screen.getByText(/The Venue, Reno/)).toBeInTheDocument();
    // A submitter name is text, never markup, and links to the user page.
    const submitter = screen.getByRole('link', { name: '<b>Sam</b>' });
    expect(submitter).toHaveAttribute('href', `/admin/users/${USER_ID}`);
    expect(submitter.querySelector('b')).toBeNull();
  });

  it('shows an event once when a later page repeats it', async () => {
    apiMock
      .onGet('/admin/reports/queue')
      .replyOnce(200, { data: [item(EVENT_A), item(EVENT_B)], cursor: 'c1' })
      .onGet('/admin/reports/queue')
      .replyOnce(200, { data: [item(EVENT_B), item(EVENT_C)], cursor: null });
    renderPage();

    await screen.findByRole('link', { name: 'Event a' });
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));

    await screen.findByRole('link', { name: 'Event c' });
    expect(screen.getAllByRole('link', { name: 'Event b' })).toHaveLength(1);
    expect(
      screen.getAllByRole('listitem').filter((li) => li.className.includes('card')),
    ).toHaveLength(3);
    expect(apiMock.history.get[1]?.params.cursor).toBe('c1');
  });

  it('sends the reason and severe filters', async () => {
    apiMock.onGet('/admin/reports/queue').reply(200, { data: [], cursor: null });
    renderPage();
    await screen.findByText('No open reports');

    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'SCAM' } });
    fireEvent.click(screen.getByLabelText(/Severe only/));

    await waitFor(() => {
      const last = apiMock.history.get[apiMock.history.get.length - 1];
      expect(last?.params).toMatchObject({ reason: 'SCAM', severe: true });
    });
  });

  it('reload starts again from the first page', async () => {
    apiMock
      .onGet('/admin/reports/queue')
      .replyOnce(200, { data: [item(EVENT_A)], cursor: 'c1' })
      .onGet('/admin/reports/queue')
      .reply(200, { data: [item(EVENT_C)], cursor: null });
    renderPage();
    await screen.findByRole('link', { name: 'Event a' });

    fireEvent.click(screen.getByRole('button', { name: 'Reload queue' }));

    await screen.findByRole('link', { name: 'Event c' });
    expect(screen.queryByRole('link', { name: 'Event a' })).not.toBeInTheDocument();
    expect(apiMock.history.get[1]?.params.cursor).toBeUndefined();
  });

  it('says so when the queue cannot be loaded', async () => {
    apiMock.onGet('/admin/reports/queue').reply(500);
    renderPage();
    expect(await screen.findByText("Couldn't load reports")).toBeInTheDocument();
  });

  it('says "Try again" when a later page fails, and the Load more button recovers', async () => {
    apiMock
      .onGet('/admin/reports/queue')
      .replyOnce(200, { data: [item(EVENT_A)], cursor: 'c1' })
      .onGet('/admin/reports/queue')
      .replyOnce(500)
      .onGet('/admin/reports/queue')
      .reply(200, { data: [item(EVENT_C)], cursor: null });
    renderPage();
    await screen.findByRole('link', { name: 'Event a' });

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText("Couldn't load more. Try again.")).toBeInTheDocument();
    expect(screen.queryByText(/Scroll/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await screen.findByRole('link', { name: 'Event c' });
  });
});
