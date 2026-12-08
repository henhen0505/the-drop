import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import type {
  AdminEventListItem,
  AdminSubmissionView,
  MatchDecision,
  ReviewedSubmission,
} from '@the-drop/types';
import { apiClient } from '../../services/api';
import AdminSubmissions from './AdminSubmissions';

const pending: AdminSubmissionView = {
  id: 's1',
  eventTitle: 'Warehouse Night',
  eventStartsAt: '2027-01-15T03:00:00.000Z',
  venueId: null,
  venueNameRaw: 'The Loft',
  venueAddressRaw: null,
  artistNames: ['DJ One'],
  description: null,
  posterImageUrl: null,
  ticketUrl: null,
  sourceUrl: null,
  ageRestriction: null,
  status: 'PENDING',
  reviewNotes: null,
  reviewedAt: null,
  mergedEventId: null,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  submitter: { id: 'u1', displayName: 'Raver', role: 'USER' },
  venue: null,
};

function reviewed(
  status: ReviewedSubmission['status'],
  dedupDecision: MatchDecision | null,
  resultEventId: string | null,
): ReviewedSubmission {
  const { submitter: _submitter, venue: _venue, ...view } = pending;
  return { ...view, status, dedupDecision, resultEventId, reviewedAt: '2026-12-08T00:00:00.000Z' };
}

describe('AdminSubmissions', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    // The reviewed submission is gone from the Pending list once it refetches.
    apiMock
      .onGet('/admin/submissions')
      .replyOnce(200, { data: [pending], cursor: null })
      .onGet('/admin/submissions')
      .reply(200, { data: [], cursor: null });
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderPage() {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <AdminSubmissions />
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  async function review(action: 'Approve' | 'Reject', result: ReviewedSubmission) {
    apiMock.onPatch('/admin/submissions/s1').reply(200, { data: result });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: action }));
    fireEvent.click(screen.getByRole('button', { name: `Confirm ${result.status.toLowerCase()}` }));
    // The card leaves the list on refetch; the notice has to outlive it.
    await screen.findByText('No submissions');
    return screen.getByRole('status');
  }

  it.each([
    {
      decision: 'NO_MATCH' as const,
      eventId: 'e9',
      text: 'Approved "Warehouse Night" as a new event. Edit the event',
      link: { name: 'Edit the event', href: '/admin/events/e9/edit' },
    },
    {
      decision: 'AUTO_MERGE' as const,
      eventId: 'e3',
      text: 'Approved "Warehouse Night". It matched an existing event and was merged into it. Edit the event',
      link: { name: 'Edit the event', href: '/admin/events/e3/edit' },
    },
    {
      decision: 'REVIEW' as const,
      eventId: null,
      text: 'Approved "Warehouse Night". It may duplicate an existing event, so it\'s waiting in Dedup Review. Open Dedup Review',
      link: { name: 'Open Dedup Review', href: '/admin/dedup' },
    },
  ])(
    'after an approval with dedup $decision, says what happened above the list',
    async ({ decision, eventId, text, link }) => {
      const notice = await review('Approve', reviewed('APPROVED', decision, eventId));
      expect(notice).toHaveTextContent(text);
      expect(notice.querySelector('a')).toHaveAttribute('href', link.href);
      expect(screen.getByRole('link', { name: link.name })).toBe(notice.querySelector('a'));
    },
  );

  it('after a rejection, says so with no link', async () => {
    const notice = await review('Reject', reviewed('REJECTED', null, null));
    expect(notice).toHaveTextContent(/^Rejected "Warehouse Night"\.$/);
    expect(notice.querySelector('a')).toBeNull();
  });

  it('after a merge, links the event it was merged into', async () => {
    const target: AdminEventListItem = {
      id: 'e5',
      title: 'Warehouse Night Main Room',
      slug: 'warehouse-night-main-room',
      startsAt: '2027-01-15T03:00:00.000Z',
      status: 'PUBLISHED',
      venue: null,
      artistCount: 0,
      primarySource: 'ADMIN',
      confidence: 'ADMIN_VERIFIED',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      sources: [],
    };
    apiMock.onGet('/admin/events').reply(200, { data: [target], cursor: null });
    apiMock.onPatch('/admin/submissions/s1').reply(200, { data: reviewed('MERGED', null, 'e5') });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Merge' }));
    fireEvent.change(screen.getByPlaceholderText('Search events by title'), {
      target: { value: 'Warehouse' },
    });
    fireEvent.click(await screen.findByRole('button', { name: /Warehouse Night Main Room/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm merged' }));
    await screen.findByText('No submissions');

    const notice = screen.getByRole('status');
    expect(notice).toHaveTextContent(
      'Merged "Warehouse Night" into the event you picked. Edit the event',
    );
    expect(notice.querySelector('a')).toHaveAttribute('href', '/admin/events/e5/edit');
  });
});
