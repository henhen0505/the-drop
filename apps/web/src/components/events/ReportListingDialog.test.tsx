import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import { ReportListingDialog } from './ReportListingDialog';

const EVENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_EVENT_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const POST_URL = `/events/${EVENT_ID}/reports`;

function error(code: string, message: string, details?: unknown) {
  return { error: { code, message, ...(details === undefined ? {} : { details }) } };
}

const slow = (status: number, body: unknown) => () =>
  new Promise<[number, unknown]>((resolve) => setTimeout(resolve, 30, [status, body]));

describe('ReportListingDialog', () => {
  let apiMock: MockAdapter;
  let queryClient: QueryClient;
  const onClose = vi.fn();

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    onClose.mockReset();
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderDialog() {
    return render(
      <QueryClientProvider client={queryClient}>
        <ReportListingDialog eventId={EVENT_ID} onClose={onClose} />
      </QueryClientProvider>,
    );
  }

  function mockNoOpenReport() {
    apiMock.onGet('/users/me/reports').reply(200, { data: [], cursor: null });
  }

  async function pickReason(value: string) {
    const select = await screen.findByLabelText("What's wrong?");
    fireEvent.change(select, { target: { value } });
  }

  const send = () => screen.getByRole('button', { name: 'Send report' });
  const posts = () => apiMock.history.post;
  const body = (index = 0) => JSON.parse(posts()[index]?.data as string) as unknown;

  it('loads the open report for this event first and shows it instead of the form', async () => {
    apiMock.onGet('/users/me/reports').reply(200, {
      data: [
        {
          id: 'r1',
          eventId: EVENT_ID,
          event: { id: EVENT_ID, title: 'T', slug: 't' },
          reason: 'SPAM',
          details: null,
          duplicateOfEventId: null,
          status: 'OPEN',
          resolution: null,
          createdAt: '2026-11-01T12:00:00.000Z',
          reviewedAt: null,
        },
      ],
      cursor: null,
    });
    renderDialog();

    expect(await screen.findByText(/You reported this on Nov 1, 2026, under review/)).toBeVisible();
    expect(screen.queryByLabelText("What's wrong?")).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send report' })).not.toBeInTheDocument();
    expect(apiMock.history.get[0]?.params).toEqual({
      eventId: EVENT_ID,
      status: 'OPEN',
      limit: 1,
    });
  });

  it('requires a reason', async () => {
    mockNoOpenReport();
    renderDialog();
    await screen.findByLabelText("What's wrong?");
    fireEvent.click(send());
    expect(await screen.findByRole('alert')).toHaveTextContent('Choose a reason');
    expect(posts()).toHaveLength(0);
  });

  it('OTHER needs at least 10 characters of details', async () => {
    mockNoOpenReport();
    apiMock.onPost(POST_URL).reply(201, { data: { id: 'r1' } });
    renderDialog();
    await pickReason('OTHER');

    fireEvent.change(screen.getByLabelText('Details'), { target: { value: '  too short ' } });
    fireEvent.click(send());
    expect(await screen.findByRole('alert')).toHaveTextContent(/at least 10 characters/);
    expect(posts()).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('Details'), {
      target: { value: '  this is long enough  ' },
    });
    fireEvent.click(send());
    expect(await screen.findByText(/Your report was sent/)).toBeInTheDocument();
    expect(body()).toEqual({ reason: 'OTHER', details: 'this is long enough' });
  });

  it('OTHER accepts exactly 10 characters after trimming, and rejects 9', async () => {
    mockNoOpenReport();
    apiMock.onPost(POST_URL).reply(201, { data: { id: 'r1' } });
    renderDialog();
    await pickReason('OTHER');

    fireEvent.change(screen.getByLabelText('Details'), { target: { value: ' 012345678 ' } });
    fireEvent.click(send());
    expect(await screen.findByRole('alert')).toHaveTextContent(/at least 10 characters/);
    expect(posts()).toHaveLength(0);

    fireEvent.change(screen.getByLabelText('Details'), { target: { value: ' 0123456789 ' } });
    fireEvent.click(send());
    expect(await screen.findByText(/Your report was sent/)).toBeInTheDocument();
    expect(body()).toEqual({ reason: 'OTHER', details: '0123456789' });
  });

  it('details are optional for other reasons and capped at 1000 characters', async () => {
    mockNoOpenReport();
    apiMock.onPost(POST_URL).reply(201, { data: { id: 'r1' } });
    renderDialog();
    await pickReason('SPAM');
    expect(screen.getByLabelText('Details (optional)')).toHaveAttribute('maxlength', '1000');
    fireEvent.click(send());
    expect(await screen.findByText(/Your report was sent/)).toBeInTheDocument();
    expect(body()).toEqual({ reason: 'SPAM' });
  });

  it('links the OTHER hint to the textarea', async () => {
    mockNoOpenReport();
    renderDialog();
    await pickReason('OTHER');
    expect(screen.getByLabelText('Details')).toHaveAccessibleDescription(/At least 10 characters/);
  });

  describe('duplicate picker', () => {
    function mockSearch() {
      apiMock.onGet('/search').reply(200, {
        data: {
          events: [
            {
              id: EVENT_ID,
              title: 'This Very Event',
              slug: 'a',
              startsAt: '2026-12-01T20:00:00.000Z',
              venue: null,
              rank: 1,
            },
            {
              id: OTHER_EVENT_ID,
              title: 'The Original',
              slug: 'b',
              startsAt: '2026-12-05T20:00:00.000Z',
              venue: { name: 'Hall', city: 'Berlin' },
              rank: 1,
            },
          ],
          artists: [],
          venues: [],
        },
      });
    }

    const searchBox = () => screen.getByLabelText(/duplicate of/i);
    const original = () => screen.findByRole('button', { name: /^The Original/ });

    async function pickOriginal() {
      fireEvent.change(searchBox(), { target: { value: 'orig' } });
      fireEvent.click(await original());
    }

    it('appears only for DUPLICATE', async () => {
      mockNoOpenReport();
      renderDialog();
      await pickReason('SPAM');
      expect(screen.queryByLabelText(/duplicate of/i)).not.toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("What's wrong?"), { target: { value: 'DUPLICATE' } });
      expect(searchBox()).toBeInTheDocument();
    });

    it('never offers the event itself, shows date and city, and sends the pick', async () => {
      mockNoOpenReport();
      mockSearch();
      apiMock.onPost(POST_URL).reply(201, { data: { id: 'r1' } });
      renderDialog();
      await pickReason('DUPLICATE');

      fireEvent.change(searchBox(), { target: { value: ' Orig ' } });
      const option = await original();
      // Asserted while the list is on screen: the event itself must be filtered out of it.
      expect(screen.queryByRole('button', { name: /This Very Event/ })).not.toBeInTheDocument();
      expect(option).toHaveTextContent(/Dec 5, 2026 · Berlin/);
      expect(apiMock.history.get.find((call) => call.url === '/search')?.params).toEqual({
        q: 'orig',
        type: 'event',
        limit: 10,
      });

      fireEvent.click(option);
      fireEvent.click(send());
      expect(await screen.findByText(/Your report was sent/)).toBeInTheDocument();
      expect(body()).toEqual({ reason: 'DUPLICATE', duplicateOfEventId: OTHER_EVENT_ID });
    });

    it('labels the picked summary and hides stale results after a pick', async () => {
      mockNoOpenReport();
      mockSearch();
      renderDialog();
      await pickReason('DUPLICATE');
      await pickOriginal();

      expect(screen.getByRole('group', { name: /duplicate of/i })).toHaveTextContent(
        /The Original/,
      );
      expect(screen.queryByRole('button', { name: /^The Original/ })).not.toBeInTheDocument();
      expect(document.querySelector('label[for="report-duplicate-search"]')).toBeNull();
    });

    it('"Change" returns to an empty search box with no stale results', async () => {
      mockNoOpenReport();
      mockSearch();
      renderDialog();
      await pickReason('DUPLICATE');
      await pickOriginal();

      fireEvent.click(screen.getByRole('button', { name: 'Change' }));
      expect(searchBox()).toHaveValue('');
      expect(screen.queryByRole('button', { name: /^The Original/ })).not.toBeInTheDocument();
    });

    it('switching away from DUPLICATE and back clears the pick and the search box', async () => {
      mockNoOpenReport();
      mockSearch();
      renderDialog();
      await pickReason('DUPLICATE');
      await pickOriginal();

      fireEvent.change(screen.getByLabelText("What's wrong?"), { target: { value: 'SCAM' } });
      fireEvent.change(screen.getByLabelText("What's wrong?"), { target: { value: 'DUPLICATE' } });
      expect(screen.queryByRole('button', { name: 'Change' })).not.toBeInTheDocument();
      expect(searchBox()).toHaveValue('');
      expect(screen.queryByRole('button', { name: /^The Original/ })).not.toBeInTheDocument();
    });

    it('typed but unpicked search text is cleared when the reason changes', async () => {
      mockNoOpenReport();
      mockSearch();
      renderDialog();
      await pickReason('DUPLICATE');
      fireEvent.change(searchBox(), { target: { value: 'orig' } });
      await original();

      fireEvent.change(screen.getByLabelText("What's wrong?"), { target: { value: 'SCAM' } });
      fireEvent.change(screen.getByLabelText("What's wrong?"), { target: { value: 'DUPLICATE' } });
      expect(searchBox()).toHaveValue('');
      expect(screen.queryByRole('button', { name: /^The Original/ })).not.toBeInTheDocument();
    });

    it('results for the previous text disappear at once when the text changes', async () => {
      mockNoOpenReport();
      mockSearch();
      renderDialog();
      await pickReason('DUPLICATE');
      fireEvent.change(searchBox(), { target: { value: 'orig' } });
      await original();

      // Still inside the 300 ms debounce: the old list must not be shown for the new text.
      fireEvent.change(searchBox(), { target: { value: 'orix' } });
      expect(screen.queryByRole('button', { name: /^The Original/ })).not.toBeInTheDocument();
    });

    it('shows no results for text under two characters', async () => {
      mockNoOpenReport();
      mockSearch();
      renderDialog();
      await pickReason('DUPLICATE');
      fireEvent.change(searchBox(), { target: { value: 'orig' } });
      await original();

      fireEvent.change(searchBox(), { target: { value: ' o ' } });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(screen.queryByRole('button', { name: /^The Original/ })).not.toBeInTheDocument();
    });

    it('a pick made before switching away is not sent', async () => {
      mockNoOpenReport();
      mockSearch();
      apiMock.onPost(POST_URL).reply(201, { data: { id: 'r1' } });
      renderDialog();
      await pickReason('DUPLICATE');
      await pickOriginal();

      fireEvent.change(screen.getByLabelText("What's wrong?"), { target: { value: 'SCAM' } });
      fireEvent.click(send());
      await screen.findByText(/Your report was sent/);
      expect(body()).toEqual({ reason: 'SCAM' });
    });

    it('does not show a search error from the previous text once the text changes', async () => {
      mockNoOpenReport();
      apiMock.onGet('/search').reply(500, error('INTERNAL_ERROR', 'x'));
      renderDialog();
      await pickReason('DUPLICATE');
      fireEvent.change(searchBox(), { target: { value: 'orig' } });
      expect(await screen.findByText('Search failed. Try again.')).toBeInTheDocument();
      fireEvent.change(searchBox(), { target: { value: 'orix' } });
      expect(screen.queryByText('Search failed. Try again.')).not.toBeInTheDocument();
    });
  });

  describe('error copy', () => {
    const cases: [string, number, unknown, RegExp][] = [
      [
        'the duplicate target',
        400,
        error('VALIDATION_ERROR', 'duplicateOfEventId does not match a listing', {
          field: 'duplicateOfEventId',
        }),
        /isn't a listing/,
      ],
      ['404', 404, error('NOT_FOUND', 'x'), /no longer available/],
      [
        '409 open cap shows the server text',
        409,
        error('CONFLICT', 'You already have 10 open reports; wait for a review'),
        /^You already have 10 open reports; wait for a review$/,
      ],
      [
        '429 shows the server text',
        429,
        error('RATE_LIMITED', 'Too many requests, slow down'),
        /^Too many requests, slow down$/,
      ],
      [
        'retryable 409',
        409,
        error('CONFLICT', 'Another change was in progress; retry'),
        /try again/i,
      ],
      ['MALFORMED_REQUEST', 400, error('MALFORMED_REQUEST', 'x'), /couldn't be read/],
    ];

    it.each(cases)('%s', async (_name, status, responseBody, expected) => {
      mockNoOpenReport();
      apiMock.onPost(POST_URL).reply(status, responseBody);
      renderDialog();
      await pickReason('SPAM');
      fireEvent.click(send());
      expect(await screen.findByRole('alert')).toHaveTextContent(expected);
    });

    it('never says "draft" for the duplicate target', async () => {
      mockNoOpenReport();
      apiMock
        .onPost(POST_URL)
        .reply(400, error('VALIDATION_ERROR', 'm', { field: 'duplicateOfEventId' }));
      renderDialog();
      await pickReason('SPAM');
      fireEvent.click(send());
      expect(await screen.findByRole('alert')).not.toHaveTextContent(/draft/i);
    });

    it('409 with a reportId shows the existing-open state', async () => {
      mockNoOpenReport();
      apiMock
        .onPost(POST_URL)
        .reply(
          409,
          error('CONFLICT', 'You already have an open report on this listing', { reportId: 'r9' }),
        );
      renderDialog();
      await pickReason('SPAM');
      fireEvent.click(send());
      expect(await screen.findByText(/You already reported this listing/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Send report' })).not.toBeInTheDocument();
    });

    it('the race-case 409 (message, no details) also shows the existing-open state', async () => {
      mockNoOpenReport();
      apiMock
        .onPost(POST_URL)
        .reply(409, error('CONFLICT', 'You already have an open report on this listing'));
      renderDialog();
      await pickReason('SPAM');
      fireEvent.click(send());
      expect(await screen.findByText(/You already reported this listing/)).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });

    it('refetches the open-report lookup after a 409', async () => {
      mockNoOpenReport();
      apiMock
        .onPost(POST_URL)
        .reply(409, error('CONFLICT', 'You already have an open report', { reportId: 'r9' }));
      renderDialog();
      await pickReason('SPAM');
      const before = apiMock.history.get.length;
      fireEvent.click(send());
      await screen.findByText(/You already reported this listing/);
      await waitFor(() => expect(apiMock.history.get.length).toBeGreaterThan(before));
    });

    it('a client validation error is shown after a server error, not hidden by it', async () => {
      mockNoOpenReport();
      apiMock.onPost(POST_URL).reply(404, error('NOT_FOUND', 'x'));
      renderDialog();
      await pickReason('SPAM');
      fireEvent.click(send());
      expect(await screen.findByRole('alert')).toHaveTextContent(/no longer available/);

      fireEvent.change(screen.getByLabelText("What's wrong?"), { target: { value: 'OTHER' } });
      fireEvent.change(screen.getByLabelText('Details'), { target: { value: 'short' } });
      fireEvent.click(send());
      await waitFor(() =>
        expect(screen.getByRole('alert')).toHaveTextContent(/at least 10 characters/),
      );
      expect(screen.getByRole('alert')).not.toHaveTextContent(/no longer available/);
      expect(posts()).toHaveLength(1);
    });
  });

  describe('guards', () => {
    it('a double-click sends one request', async () => {
      mockNoOpenReport();
      apiMock.onPost(POST_URL).reply(slow(201, { data: {} }));
      renderDialog();
      await pickReason('SPAM');
      const button = send();
      fireEvent.click(button);
      fireEvent.click(button);
      await screen.findByText(/Your report was sent/);
      expect(posts()).toHaveLength(1);
    });

    it('Cancel in the same tick as Send does not close the dialog mid-request', async () => {
      mockNoOpenReport();
      apiMock.onPost(POST_URL).reply(slow(201, { data: {} }));
      renderDialog();
      await pickReason('SPAM');
      fireEvent.click(send());
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
      expect(onClose).not.toHaveBeenCalled();

      await screen.findByText(/Your report was sent/);
      fireEvent.click(screen.getByRole('button', { name: 'Close' }));
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it('moves focus to Close after a successful send', async () => {
      mockNoOpenReport();
      apiMock.onPost(POST_URL).reply(201, { data: {} });
      renderDialog();
      await pickReason('SPAM');
      // A real click focuses the Send button, which unmounts once the report is sent.
      send().focus();
      fireEvent.click(send());
      await screen.findByText(/Your report was sent/);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Close' })).toHaveFocus());
    });

    it('releases the guard after a fast 409 so the user can retry', async () => {
      mockNoOpenReport();
      apiMock
        .onPost(POST_URL)
        .replyOnce(409, error('CONFLICT', '10 open reports already'))
        .onPost(POST_URL)
        .reply(201, { data: {} });
      renderDialog();
      await pickReason('SPAM');
      fireEvent.click(send());
      await screen.findByRole('alert');
      fireEvent.click(send());
      await screen.findByText(/Your report was sent/);
      expect(posts()).toHaveLength(2);
    });

    it('Cancel closes when idle, and focus starts on Cancel', async () => {
      mockNoOpenReport();
      renderDialog();
      await screen.findByLabelText("What's wrong?");
      expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });
});
