import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import MockAdapter from 'axios-mock-adapter';
import type { MyReportView } from '@the-drop/types';
import { apiClient } from '../services/api';
import MyReports from './MyReports';

function report(overrides: Partial<MyReportView> & { id: string }): MyReportView {
  return {
    eventId: 'e1',
    event: { id: 'e1', title: 'Warehouse Night', slug: 'warehouse-night' },
    reason: 'WRONG_VENUE',
    details: null,
    duplicateOfEventId: null,
    status: 'OPEN',
    resolution: null,
    createdAt: '2026-11-01T12:00:00.000Z',
    reviewedAt: null,
    ...overrides,
  };
}

describe('MyReports', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderPage() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <MyReports />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  it('links the title only when the event has a slug', async () => {
    apiMock.onGet('/users/me/reports').reply(200, {
      data: [
        report({ id: 'r1' }),
        report({ id: 'r2', event: { id: 'e2', title: 'Hidden Party', slug: null } }),
      ],
      cursor: null,
    });
    renderPage();

    const link = await screen.findByRole('link', { name: 'Warehouse Night' });
    expect(link).toHaveAttribute('href', '/events/warehouse-night');
    expect(screen.getByText('Hidden Party')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Hidden Party' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('link')).toHaveLength(1);
  });

  it('describes status and resolution in plain language', async () => {
    apiMock.onGet('/users/me/reports').reply(200, {
      data: [
        report({ id: 'r1' }),
        report({ id: 'r2', status: 'RESOLVED', resolution: 'EVENT_UPDATED' }),
        report({ id: 'r3', status: 'DISMISSED' }),
      ],
      cursor: null,
    });
    renderPage();

    expect(await screen.findByText('Under review')).toBeInTheDocument();
    expect(screen.getByText(/Resolved\. The listing was updated\./)).toBeInTheDocument();
    expect(screen.getByText(/No changes were made/)).toBeInTheDocument();
  });

  it('renders details as text, not markup', async () => {
    apiMock.onGet('/users/me/reports').reply(200, {
      data: [report({ id: 'r1', details: '<img src=x onerror=alert(1)>' })],
      cursor: null,
    });
    const { container } = renderPage();

    expect(await screen.findByText('<img src=x onerror=alert(1)>')).toBeInTheDocument();
    expect(container.querySelector('img')).toBeNull();
  });

  it('loads the next page with the cursor and hides the button at the end', async () => {
    apiMock.onGet('/users/me/reports').reply((config) => {
      const cursor = (config.params as { cursor?: string }).cursor;
      return cursor === undefined
        ? [200, { data: [report({ id: 'r1' })], cursor: 'c1' }]
        : [
            200,
            {
              data: [report({ id: 'r2', event: { id: 'e2', title: 'Second Page', slug: 's' } })],
              cursor: null,
            },
          ];
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Second Page')).toBeInTheDocument();
    expect(screen.getByText('Warehouse Night')).toBeInTheDocument();
    expect(apiMock.history.get[1]?.params).toMatchObject({ cursor: 'c1' });
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument(),
    );
  });

  it('shows an empty state', async () => {
    apiMock.onGet('/users/me/reports').reply(200, { data: [], cursor: null });
    renderPage();
    expect(await screen.findByText('No reports yet')).toBeInTheDocument();
  });
});
