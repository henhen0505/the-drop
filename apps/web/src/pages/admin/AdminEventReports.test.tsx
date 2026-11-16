import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider, focusManager } from '@tanstack/react-query';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import AdminEventReports from './AdminEventReports';

const EVENT_ID = 'abcdefab-abcd-4bcd-8bcd-abcdefabcdef';
const OTHER_EVENT_ID = 'fedcbafe-dcba-4cba-8cba-fedcbafedcba';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const VENUE_ID = '22222222-2222-4222-8222-222222222222';
// Opaque: carries microseconds a Date would drop.
const TOKEN = '2026-11-01T12:00:00.123456Z';

type Json = Record<string, unknown>;
type Reply = [number, unknown];

function makeReport(n: number, overrides: Json = {}): Json {
  return {
    id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
    eventId: EVENT_ID,
    event: {
      id: EVENT_ID,
      title: 'Live Title',
      slug: 'live-title',
      status: 'PUBLISHED',
      startsAt: '2026-12-01T00:00:00.000Z',
      updatedAt: TOKEN,
    },
    reason: 'WRONG_DATE_TIME',
    details: `details ${n}`,
    duplicateOfEventId: null,
    status: 'OPEN',
    resolution: null,
    // Lower n is newer, matching the API's createdAt-descending order.
    createdAt: new Date(Date.UTC(2026, 10, 1, 12, 0, 0) - n * 60_000).toISOString(),
    reviewedAt: null,
    eventSnapshot: {
      title: 'Live Title',
      startsAt: '2026-12-01T00:00:00.000Z',
      status: 'PUBLISHED',
      venueId: VENUE_ID,
      venueName: 'Club',
      updatedAt: '2026-10-01T00:00:00.000Z',
    },
    reporter: {
      id: USER_ID,
      displayName: `Reporter ${n}`,
      role: 'USER',
      stats: { open: 1, resolved: 2, dismissed: 3 },
    },
    resolutionNote: null,
    reviewedBy: null,
    ...overrides,
  };
}

function reports(count: number, start = 1): Json[] {
  return Array.from({ length: count }, (_, index) => makeReport(start + index));
}

function liveEvent(status: string): Json {
  return {
    id: EVENT_ID,
    title: 'Live Title',
    slug: 'live-title',
    status,
    startsAt: '2026-12-01T00:00:00.000Z',
    updatedAt: TOKEN,
  };
}

function detail(overrides: Json = {}): Json {
  return {
    id: EVENT_ID,
    title: 'Live Title',
    venue: { id: VENUE_ID, name: 'Club', slug: 'club', city: 'Reno', state: 'NV' },
    updatedAt: TOKEN,
    ...overrides,
  };
}

function error(status: number, message: string, details?: unknown): Reply {
  return [status, { error: { code: status === 409 ? 'CONFLICT' : 'ERROR', message, details } }];
}

const STALE = error(409, 'Event was changed since it was loaded', {
  reason: 'STALE',
  updatedAt: '2026-11-02T00:00:00.000Z',
});

const ok = (): Reply => [200, { data: { resolvedCount: 3, reportIds: [] } }];

function mismatch(resolution: string) {
  return error(
    409,
    `${resolution} needs an admin edit or merge of the event after the report was filed`,
    { reason: 'RESOLUTION_MISMATCH', resolution },
  );
}

/** A promise a reply can wait on, so a request stays in flight until the test lets it go. */
function gate() {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe('AdminEventReports', () => {
  let apiMock: MockAdapter;
  let queryClient: QueryClient;
  // Every write, in the order the server saw it.
  let calls: string[];
  let openPages: Record<string, { data: Json[]; cursor: string | null; wait?: Promise<void> }>;
  let closedReports: Record<string, Json[]>;
  let eventDetail: Json;
  let patchReply: () => Reply | Promise<Reply>;
  let resolveReplies: (() => Reply | Promise<Reply>)[];
  let reviewReply: () => Reply | Promise<Reply>;
  let openFail: boolean;
  let otherStatus: string;
  let otherFails: boolean;
  let eventGate: Promise<void> | undefined;

  const resolveBodies = () =>
    apiMock.history.post
      .filter((request) => request.url === '/admin/reports/resolve')
      .map((request) => JSON.parse(request.data as string) as Json);
  const eventPatches = () =>
    apiMock.history.patch.filter((request) => request.url === `/admin/events/${EVENT_ID}`);
  const reportGets = () =>
    apiMock.history.get.filter((request) => request.url === '/admin/reports');

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    calls = [];
    openPages = { first: { data: reports(3), cursor: null } };
    closedReports = {};
    eventDetail = detail();
    patchReply = () => [200, { data: detail() }];
    resolveReplies = [() => ok()];
    reviewReply = () => [200, { data: makeReport(1, { status: 'RESOLVED' }) }];
    openFail = false;
    otherStatus = 'PUBLISHED';
    otherFails = false;
    eventGate = undefined;

    apiMock.onGet(/\/admin\/events\/[0-9a-f-]+$/).reply(async (config) => {
      await eventGate;
      const other = config.url?.endsWith(OTHER_EVENT_ID);
      if (other && otherFails) return [500, { error: { code: 'ERROR', message: 'down' } }];
      return [
        200,
        {
          data: other
            ? detail({ id: OTHER_EVENT_ID, title: 'Other Title', status: otherStatus })
            : config.url?.endsWith(EVENT_ID)
              ? eventDetail
              : detail({
                  id: config.url?.split('/').pop(),
                  title: `Listing ${config.url?.slice(-4)}`,
                }),
        },
      ];
    });
    apiMock.onPost('/admin/events/merge').reply(200, { data: detail({ id: OTHER_EVENT_ID }) });
    apiMock.onGet('/admin/reports').reply(async (config) => {
      const { status, cursor, eventId } = config.params as Json;
      if (eventId === OTHER_EVENT_ID) {
        return [200, { data: [makeReport(9, { eventId: OTHER_EVENT_ID })], cursor: null }];
      }
      if (status === 'OPEN') {
        if (openFail) return [500, { error: { code: 'ERROR', message: 'down' } }];
        const page = openPages[String(cursor ?? 'first')];
        if (!page) return [404, { error: { code: 'NOT_FOUND', message: 'no page' } }];
        await page.wait;
        return [200, { data: page.data, cursor: page.cursor }];
      }
      return [200, { data: closedReports[String(status)] ?? [], cursor: null }];
    });
    apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(async () => {
      calls.push('PATCH');
      return patchReply();
    });
    apiMock.onPost('/admin/reports/resolve').reply(async () => {
      calls.push('RESOLVE');
      const reply = resolveReplies.length > 1 ? resolveReplies.shift() : resolveReplies[0];
      return reply ? reply() : [500, {}];
    });
    apiMock.onPatch(/\/admin\/reports\/[0-9a-f-]+$/).reply(async () => {
      calls.push('REVIEW');
      return reviewReply();
    });
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderAt(path = `/admin/reports/${EVENT_ID}`) {
    return render(
      <MemoryRouter initialEntries={[path]}>
        <QueryClientProvider client={queryClient}>
          <Link to={`/admin/reports/${OTHER_EVENT_ID}`}>go to other</Link>
          <Routes>
            <Route path="/admin/reports/:eventId" element={<AdminEventReports />} />
          </Routes>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  /** The page, loaded, with every open report on screen and the actions unlocked. */
  async function ready() {
    renderAt();
    await screen.findByText('Reporter 1');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Already fixed' })).toBeEnabled(),
    );
  }

  const button = (name: string | RegExp) => screen.getByRole('button', { name });
  const dialog = () => screen.getByRole('dialog');
  const inDialog = (name: string | RegExp) => within(dialog()).getByRole('button', { name });

  describe('guards', () => {
    it('does not call the API for an id that is not a UUID', () => {
      renderAt('/admin/reports/not-a-uuid');
      expect(screen.getByText('Event not found')).toBeInTheDocument();
      expect(apiMock.history.get).toHaveLength(0);
    });

    it('asks for the lowercased id when the URL has capitals', async () => {
      renderAt(`/admin/reports/${EVENT_ID.toUpperCase()}`);
      await screen.findByText('Reporter 1');
      expect(reportGets()[0]?.params.eventId).toBe(EVENT_ID);
    });

    it('remounts for another event: no dialog, note or retry carries over', async () => {
      await ready();
      fireEvent.click(button('Already fixed'));
      fireEvent.change(screen.getByLabelText(/Note/), { target: { value: 'typed for A' } });
      expect(dialog()).toBeInTheDocument();

      fireEvent.click(screen.getByRole('link', { name: 'go to other' }));

      await screen.findByText('Reporter 9');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.queryByDisplayValue('typed for A')).not.toBeInTheDocument();
      expect(reportGets().some((request) => request.params.eventId === OTHER_EVENT_ID)).toBe(true);
    });
  });

  describe('rendering', () => {
    it('renders reporter and admin text as text', async () => {
      const hostile = '<img src=x onerror=alert(1)>';
      openPages.first = {
        data: [
          makeReport(1, {
            details: hostile,
            reporter: {
              id: USER_ID,
              displayName: '<script>boom()</script>',
              role: 'USER',
              stats: { open: 1, resolved: 0, dismissed: 0 },
            },
          }),
        ],
        cursor: null,
      };
      closedReports.RESOLVED = [
        makeReport(2, {
          status: 'RESOLVED',
          resolution: 'ALREADY_FIXED',
          resolutionNote: '<b>note</b>',
          reviewedBy: { id: USER_ID, displayName: '<i>Admin</i>' },
          reviewedAt: '2026-11-02T00:00:00.000Z',
        }),
      ];
      const { container } = renderAt();

      expect(await screen.findByText(hostile)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: '<script>boom()</script>' })).toHaveAttribute(
        'href',
        `/admin/users/${USER_ID}`,
      );
      fireEvent.click(screen.getByRole('button', { name: 'Resolved' }));
      expect(await screen.findByText(/Admin note: <b>note<\/b>/)).toBeInTheDocument();
      expect(screen.getByText(/by <i>Admin<\/i>/)).toBeInTheDocument();
      expect(container.querySelector('img, script, b, i')).toBeNull();
    });

    it('shows the reporter stats and the admin-only note on closed reports', async () => {
      closedReports.DISMISSED = [
        makeReport(2, { status: 'DISMISSED', resolutionNote: 'looked fine' }),
      ];
      renderAt();
      await screen.findByText('Reporter 1');
      expect(screen.getAllByText(/Their reports: 1 open, 2 resolved, 3 dismissed/)).toHaveLength(3);

      fireEvent.click(screen.getByRole('button', { name: 'Dismissed' }));
      expect(await screen.findByText('Admin note: looked fine')).toBeInTheDocument();
      const closedList = screen.getByText('Admin note: looked fine').closest('li');
      expect(
        within(closedList as HTMLElement).queryByRole('button', { name: /Resolve|Dismiss/ }),
      ).toBeNull();
    });

    it('shows the snapshot against the live listing, marking only what changed', async () => {
      openPages.first = {
        data: [
          makeReport(1, {
            event: {
              id: EVENT_ID,
              title: 'New Title',
              slug: 's',
              status: 'CANCELLED',
              // Same instant as the snapshot, written differently: not a change.
              startsAt: '2026-12-01T00:00:00.000Z',
              updatedAt: TOKEN,
            },
            eventSnapshot: {
              title: 'Old Title',
              startsAt: '2026-12-01T00:00:00Z',
              status: 'PUBLISHED',
              venueId: '33333333-3333-4333-8333-333333333333',
              venueName: 'Old Club',
              updatedAt: '2026-10-01T00:00:00.000Z',
            },
          }),
        ],
        cursor: null,
      };
      renderAt();
      await screen.findByText('Reporter 1');
      await screen.findByText(/Old Club/);

      const row = (label: string) => screen.getByRole('rowheader', { name: label }).closest('tr');
      const changed = (label: string) =>
        within(row(label) as HTMLElement).queryByText('(changed)') !== null;
      expect(changed('Title')).toBe(true);
      expect(changed('Status')).toBe(true);
      expect(changed('Venue')).toBe(true);
      expect(changed('Starts')).toBe(false);
      expect(within(row('Title') as HTMLElement).getByText('Old Title')).toBeInTheDocument();
      expect(within(row('Venue') as HTMLElement).getByText('Club')).toBeInTheDocument();
    });

    it('marks nothing changed when the listing matches its snapshot', async () => {
      await ready();
      expect(screen.queryByText('(changed)')).not.toBeInTheDocument();
    });

    it('does not call the venue changed when the live event fails to load', async () => {
      apiMock.onGet(/\/admin\/events\/[0-9a-f-]+$/).reply(500);
      renderAt();
      await screen.findByText('Reporter 1');
      await waitFor(() => expect(screen.getAllByText('Unavailable').length).toBeGreaterThan(0));
      expect(screen.queryByText('(changed)')).not.toBeInTheDocument();
    });
  });

  describe('quick actions: the listing change goes first', () => {
    it('cancel: PATCH with the opaque token, only then resolve EVENT_CANCELLED', async () => {
      const patchGate = gate();
      patchReply = () => patchGate.promise.then(() => [200, { data: detail() }]);
      await ready();

      fireEvent.click(button('Actually cancelled'));
      fireEvent.click(inDialog('Cancel listing and resolve'));

      await waitFor(() => expect(calls).toEqual(['PATCH']));
      // The PATCH is still in flight: nothing may have been resolved yet.
      expect(resolveBodies()).toHaveLength(0);
      expect(JSON.parse(eventPatches()[0]?.data as string)).toEqual({
        status: 'CANCELLED',
        expectedUpdatedAt: TOKEN,
      });

      await act(async () => patchGate.release());
      await waitFor(() => expect(calls).toEqual(['PATCH', 'RESOLVE']));
      expect(resolveBodies()[0]).toMatchObject({
        eventId: EVENT_ID,
        status: 'RESOLVED',
        resolution: 'EVENT_CANCELLED',
      });
      expect(await screen.findByText('Closed 3 reports.')).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('unpublish: PATCH to DRAFT, then resolve EVENT_UNPUBLISHED', async () => {
      await ready();
      fireEvent.click(button('Spam or scam: unpublish'));
      fireEvent.click(inDialog('Unpublish and resolve'));

      await waitFor(() => expect(calls).toEqual(['PATCH', 'RESOLVE']));
      expect(JSON.parse(eventPatches()[0]?.data as string)).toEqual({
        status: 'DRAFT',
        expectedUpdatedAt: TOKEN,
      });
      expect(resolveBodies()[0]?.resolution).toBe('EVENT_UNPUBLISHED');
    });

    it('does not resolve when the PATCH is refused, and says nothing was changed', async () => {
      patchReply = () => error(400, 'boom');
      await ready();

      fireEvent.click(button('Actually cancelled'));
      fireEvent.click(inDialog('Cancel listing and resolve'));

      expect(
        await within(dialog()).findByText(/The listing was not changed and no reports were closed/),
      ).toBeInTheDocument();
      expect(calls).toEqual(['PATCH']);
      expect(resolveBodies()).toHaveLength(0);
      expect(screen.queryByText(/Listing updated; reports still open/)).not.toBeInTheDocument();
    });

    it('on STALE: reloads, tells the admin, and never resolves', async () => {
      patchReply = () => STALE;
      await ready();
      const before = reportGets().length;

      fireEvent.click(button('Actually cancelled'));
      fireEvent.click(inDialog('Cancel listing and resolve'));

      expect(await screen.findByText(/changed since you opened this page/)).toBeInTheDocument();
      expect(screen.getByText(/no reports were closed/)).toBeInTheDocument();
      expect(calls).toEqual(['PATCH']);
      expect(resolveBodies()).toHaveLength(0);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      await waitFor(() => expect(reportGets().length).toBeGreaterThan(before));
    });

    it('keeps a persistent retry state when the resolve fails after the PATCH, and retries only the resolve', async () => {
      resolveReplies = [() => error(500, 'database is down'), () => ok()];
      await ready();

      fireEvent.click(button('Actually cancelled'));
      fireEvent.click(inDialog('Cancel listing and resolve'));

      const alert = await screen.findByText(/Listing updated; reports still open/);
      expect(alert).toHaveTextContent('database is down');
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      // The reports are still in the queue.
      expect(screen.getByText('Reporter 1')).toBeInTheDocument();

      fireEvent.click(button('Retry resolve'));

      await waitFor(() => expect(calls).toEqual(['PATCH', 'RESOLVE', 'RESOLVE']));
      expect(eventPatches()).toHaveLength(1);
      expect(resolveBodies()[1]).toEqual(resolveBodies()[0]);
      await waitFor(() =>
        expect(screen.queryByText(/Listing updated; reports still open/)).not.toBeInTheDocument(),
      );
      expect(screen.getByText('Closed 3 reports.')).toBeInTheDocument();
    });

    it('keeps the retry state, with the new reason, when the retry fails too', async () => {
      resolveReplies = [() => error(500, 'first failure'), () => error(500, 'second failure')];
      await ready();
      fireEvent.click(button('Actually cancelled'));
      fireEvent.click(inDialog('Cancel listing and resolve'));
      await screen.findByText(/first failure/);

      fireEvent.click(button('Retry resolve'));

      expect(await screen.findByText(/second failure/)).toBeInTheDocument();
      expect(button('Retry resolve')).toBeEnabled();
    });

    it('has no listing-changing actions when the loaded reports disagree about the token', async () => {
      openPages.first = {
        data: [
          makeReport(1),
          makeReport(2, {
            event: {
              id: EVENT_ID,
              title: 'Live Title',
              slug: 's',
              status: 'PUBLISHED',
              startsAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-11-01T12:00:05.000Z',
            },
          }),
        ],
        cursor: null,
      };
      renderAt();
      await screen.findByText('Reporter 1');
      await waitFor(() => expect(button('Already fixed')).toBeEnabled());

      expect(button('Actually cancelled')).toBeDisabled();
      expect(button('Spam or scam: unpublish')).toBeDisabled();
      expect(button('Reload reports')).toBeInTheDocument();
    });

    it('resolve without a listing change sends no PATCH', async () => {
      await ready();
      fireEvent.click(button('Already fixed'));
      fireEvent.click(inDialog('Resolve'));

      await waitFor(() => expect(calls).toEqual(['RESOLVE']));
      expect(resolveBodies()[0]?.resolution).toBe('ALREADY_FIXED');
    });

    it('dismiss all: a danger confirm that opens on Cancel, and sends no resolution', async () => {
      await ready();
      fireEvent.click(button('Not valid: dismiss all'));

      expect(inDialog('Cancel')).toHaveFocus();
      expect(resolveBodies()).toHaveLength(0);

      fireEvent.click(inDialog('Dismiss all'));
      await waitFor(() => expect(resolveBodies()).toHaveLength(1));
      const body = resolveBodies()[0] as Json;
      expect(body.status).toBe('DISMISSED');
      expect(body).not.toHaveProperty('resolution');
    });

    it('opens the merge modal for the duplicate action', async () => {
      await ready();
      fireEvent.click(button('Duplicate: merge'));
      expect(await screen.findByText(/Merge into "Live Title"/)).toBeInTheDocument();
    });

    it('links the wrong-info action to the edit form', async () => {
      await ready();
      expect(screen.getByRole('link', { name: 'Wrong info: edit listing' })).toHaveAttribute(
        'href',
        `/admin/events/${EVENT_ID}/edit`,
      );
    });
  });

  describe('resolution rules', () => {
    it('shows the server message and what to do when EVENT_UPDATED has no edit after the report', async () => {
      resolveReplies = [() => mismatch('EVENT_UPDATED')];
      await ready();

      fireEvent.click(button('Mark updated'));
      fireEvent.click(inDialog('Resolve'));

      const alert = await within(dialog()).findByText(/needs an admin edit or merge/);
      expect(alert).toHaveTextContent(
        'No edit after the newest report; edit the listing first, or use Already fixed.',
      );
      // Not a retry state: no listing change happened.
      expect(screen.queryByText(/Listing updated; reports still open/)).not.toBeInTheDocument();
    });

    it('a stale server error does not hide a new note problem', async () => {
      resolveReplies = [() => mismatch('EVENT_UPDATED')];
      await ready();
      fireEvent.click(button('Mark updated'));
      fireEvent.click(inDialog('Resolve'));
      await within(dialog()).findByText(/needs an admin edit or merge/);

      fireEvent.change(screen.getByLabelText(/Note/), {
        target: { value: `bad${String.fromCharCode(0)}` },
      });

      expect(
        within(dialog()).getByText('The note cannot contain a NUL character.'),
      ).toBeInTheDocument();
      expect(inDialog('Resolve')).toBeDisabled();
    });
  });

  describe('R-1: what a bulk close names', () => {
    it('sends reportIds when 50 or fewer reports are on screen, and no bound', async () => {
      await ready();
      fireEvent.click(button('Resolve all...'));
      expect(
        within(dialog()).getByText(/closes the 3 open reports listed below/),
      ).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Resolution'), { target: { value: 'ALREADY_FIXED' } });
      fireEvent.click(inDialog('Resolve all'));

      await waitFor(() => expect(resolveBodies()).toHaveLength(1));
      const body = resolveBodies()[0] as Json;
      expect(body.reportIds).toEqual(reports(3).map((report) => report.id));
      expect(body).not.toHaveProperty('filedAtOrBefore');
      expect(body.resolution).toBe('ALREADY_FIXED');
    });

    it('loads every open report before offering resolve-all, then sends the newest createdAt', async () => {
      const second = gate();
      openPages = {
        first: { data: reports(30, 1), cursor: 'p2' },
        p2: { data: reports(21, 31), cursor: null, wait: second.promise },
      };
      renderAt();
      await screen.findByText('Reporter 1');

      // Page 2 is still loading: nothing that closes reports may be offered.
      await screen.findByText(/Loading every open report \(30 so far\)/);
      expect(button('Resolve all...')).toBeDisabled();
      expect(button('Already fixed')).toBeDisabled();
      expect(button('Not valid: dismiss all')).toBeDisabled();

      await act(async () => second.release());
      await waitFor(() => expect(button('Resolve all...')).toBeEnabled());
      expect(screen.getByText('Open reports (51)')).toBeInTheDocument();

      fireEvent.click(button('Resolve all...'));
      expect(
        within(dialog()).getByText(/51 open reports are loaded, and this closes all of them/),
      ).toBeInTheDocument();
      fireEvent.click(inDialog('Resolve all'));

      await waitFor(() => expect(resolveBodies()).toHaveLength(1));
      const body = resolveBodies()[0] as Json;
      expect(body).not.toHaveProperty('reportIds');
      // reports(1) is the newest of the 51.
      expect(body.filedAtOrBefore).toBe(makeReport(1).createdAt);
    });

    it('offers a retry when a page of open reports fails to load, and keeps actions off', async () => {
      openPages = { first: { data: reports(30, 1), cursor: 'p2' } };
      renderAt();
      await screen.findByText(/Loading every open report/);
      await screen.findByRole('button', { name: 'Retry loading' });
      expect(button('Resolve all...')).toBeDisabled();

      openPages.p2 = { data: reports(1, 31), cursor: null };
      fireEvent.click(button('Retry loading'));
      await waitFor(() => expect(button('Resolve all...')).toBeEnabled());
    });
  });

  describe('single report', () => {
    it('resolves one report with a chosen resolution and a trimmed note', async () => {
      await ready();
      const card = screen.getByText('Reporter 2').closest('li') as HTMLElement;
      fireEvent.click(within(card).getByRole('button', { name: 'Resolve...' }));

      const choices = within(screen.getByLabelText('Resolution')).getAllByRole('option');
      expect(choices).toHaveLength(5);
      fireEvent.change(screen.getByLabelText('Resolution'), { target: { value: 'ALREADY_FIXED' } });
      fireEvent.change(screen.getByLabelText(/Note/), { target: { value: '  synced  ' } });
      fireEvent.click(inDialog('Resolve'));

      await waitFor(() => expect(calls).toEqual(['REVIEW']));
      const request = apiMock.history.patch.find((entry) =>
        /admin\/reports\//.test(entry.url ?? ''),
      );
      expect(request?.url).toBe(`/admin/reports/${(makeReport(2) as { id: string }).id}`);
      expect(JSON.parse(request?.data as string)).toEqual({
        status: 'RESOLVED',
        resolution: 'ALREADY_FIXED',
        note: 'synced',
      });
      expect(await screen.findByText('Report closed.')).toBeInTheDocument();
    });

    it('dismisses one report without a resolution', async () => {
      await ready();
      const card = screen.getByText('Reporter 1').closest('li') as HTMLElement;
      fireEvent.click(within(card).getByRole('button', { name: 'Dismiss...' }));
      fireEvent.click(inDialog('Dismiss'));

      await waitFor(() => expect(calls).toEqual(['REVIEW']));
      const request = apiMock.history.patch.find((entry) =>
        /admin\/reports\//.test(entry.url ?? ''),
      );
      expect(JSON.parse(request?.data as string)).toEqual({ status: 'DISMISSED' });
    });

    it('shows a mismatch for one report in the dialog', async () => {
      reviewReply = () => mismatch('EVENT_CANCELLED');
      await ready();
      const card = screen.getByText('Reporter 1').closest('li') as HTMLElement;
      fireEvent.click(within(card).getByRole('button', { name: 'Resolve...' }));
      fireEvent.change(screen.getByLabelText('Resolution'), {
        target: { value: 'EVENT_CANCELLED' },
      });
      fireEvent.click(inDialog('Resolve'));

      expect(
        await within(dialog()).findByText(/Change the listing first, or use Already fixed/),
      ).toBeInTheDocument();
    });
  });

  describe('the note', () => {
    it('blocks a note over 2000 characters and a NUL byte, and sends nothing', async () => {
      await ready();
      fireEvent.click(button('Already fixed'));

      fireEvent.change(screen.getByLabelText(/Note/), { target: { value: 'a'.repeat(2001) } });
      expect(within(dialog()).getByText(/too long/)).toBeInTheDocument();
      expect(inDialog('Resolve')).toBeDisabled();
      fireEvent.click(inDialog('Resolve'));

      fireEvent.change(screen.getByLabelText(/Note/), {
        target: { value: `a${String.fromCharCode(0)}` },
      });
      expect(within(dialog()).getByText(/NUL/)).toBeInTheDocument();
      expect(inDialog('Resolve')).toBeDisabled();

      expect(resolveBodies()).toHaveLength(0);
    });

    it('accepts exactly 2000 characters', async () => {
      await ready();
      fireEvent.click(button('Already fixed'));
      fireEvent.change(screen.getByLabelText(/Note/), { target: { value: 'a'.repeat(2000) } });
      fireEvent.click(inDialog('Resolve'));

      await waitFor(() => expect(resolveBodies()).toHaveLength(1));
      expect((resolveBodies()[0]?.note as string).length).toBe(2000);
    });
  });

  describe('in-flight guards', () => {
    it('sends one request when Confirm is clicked twice in the same tick', async () => {
      const hold = gate();
      resolveReplies = [() => hold.promise.then(() => ok())];
      await ready();
      fireEvent.click(button('Already fixed'));
      const confirm = inDialog('Resolve');

      act(() => {
        fireEvent.click(confirm);
        fireEvent.click(confirm);
      });
      await waitFor(() => expect(calls).toEqual(['RESOLVE']));
      await act(async () => hold.release());
      await screen.findByText('Closed 3 reports.');

      expect(calls).toEqual(['RESOLVE']);
    });

    it('a Cancel in the same tick as Confirm cannot close the dialog mid-request', async () => {
      const hold = gate();
      resolveReplies = [() => hold.promise.then(() => ok())];
      await ready();
      fireEvent.click(button('Already fixed'));
      const confirm = inDialog('Resolve');
      const cancel = inDialog('Cancel');

      act(() => {
        fireEvent.click(confirm);
        fireEvent.click(cancel);
      });

      await waitFor(() => expect(calls).toEqual(['RESOLVE']));
      expect(screen.getByRole('dialog')).toBeInTheDocument();

      await act(async () => hold.release());
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
      expect(screen.getByText('Closed 3 reports.')).toBeInTheDocument();
    });

    it('releases the guard after a failure, so the admin can try again', async () => {
      resolveReplies = [() => error(500, 'first failure'), () => ok()];
      await ready();
      fireEvent.click(button('Already fixed'));
      fireEvent.click(inDialog('Resolve'));
      await within(dialog()).findByText('first failure');

      fireEvent.click(inDialog('Resolve'));

      await screen.findByText('Closed 3 reports.');
      expect(calls).toEqual(['RESOLVE', 'RESOLVE']);
    });
  });

  describe('refreshing after writes', () => {
    it.each([
      ['success', () => ok()],
      ['a 409', () => error(409, 'Report has already been reviewed')],
    ])('refetches the reports and the event after %s', async (_name, reply) => {
      resolveReplies = [reply];
      await ready();
      const reportsBefore = reportGets().length;
      const eventsBefore = apiMock.history.get.filter((entry) =>
        /admin\/events\//.test(entry.url ?? ''),
      ).length;

      fireEvent.click(button('Already fixed'));
      fireEvent.click(inDialog('Resolve'));

      await waitFor(() => expect(reportGets().length).toBeGreaterThan(reportsBefore));
      await waitFor(() =>
        expect(
          apiMock.history.get.filter((entry) => /admin\/events\//.test(entry.url ?? '')).length,
        ).toBeGreaterThan(eventsBefore),
      );
    });
  });

  describe('W-1: the dialog acts on what it showed', () => {
    const refocus = () =>
      act(() => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });

    it('a report filed after the dialog opened is not closed by Dismiss all (window refocus)', async () => {
      await ready();
      fireEvent.click(button('Not valid: dismiss all'));
      expect(within(dialog()).getByText(/closes the 3 open reports/)).toBeInTheDocument();

      openPages.first = {
        data: [...reports(3), makeReport(4, { reason: 'SCAM' })],
        cursor: null,
      };
      refocus();
      await screen.findByText('Open reports (4)');
      expect(
        await within(dialog()).findByText(/changed since you opened this/),
      ).toBeInTheDocument();
      // Still the 3 reports it announced.
      expect(within(dialog()).getByText(/closes the 3 open reports/)).toBeInTheDocument();

      fireEvent.click(inDialog('Dismiss all'));

      await waitFor(() => expect(resolveBodies()).toHaveLength(1));
      expect(resolveBodies()[0]?.reportIds).toEqual(reports(3).map((report) => report.id));
    });

    it('a cancel sends the token it was opened with, so a sync in between still gets STALE', async () => {
      patchReply = () => STALE;
      await ready();
      fireEvent.click(button('Actually cancelled'));

      const synced = '2026-11-02T08:00:00.654321Z';
      openPages.first = {
        data: reports(3).map((report) => ({
          ...report,
          event: { ...(report.event as Json), updatedAt: synced },
        })),
        cursor: null,
      };
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: ['admin-reports'] });
      });
      await within(dialog()).findByText(/changed since you opened this/);

      fireEvent.click(inDialog('Cancel listing and resolve'));

      await waitFor(() => expect(eventPatches()).toHaveLength(1));
      expect(JSON.parse(eventPatches()[0]?.data as string).expectedUpdatedAt).toBe(TOKEN);
      expect(await screen.findByText(/changed since you opened this page/)).toBeInTheDocument();
      expect(resolveBodies()).toHaveLength(0);
    });

    it('says the reports are no longer open, not "loading", when they vanish under the dialog', async () => {
      await ready();
      fireEvent.click(button('Already fixed'));
      openPages.first = { data: [], cursor: null };
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: ['admin-reports'] });
      });

      await within(dialog()).findByText(/changed since you opened this/);
      fireEvent.click(inDialog('Resolve'));

      expect(await within(dialog()).findByText(/no longer open/)).toBeInTheDocument();
      expect(screen.queryByText(/still loading/)).not.toBeInTheDocument();
      expect(resolveBodies()).toHaveLength(0);
    });
  });

  describe('W-2: a failed refresh', () => {
    it('shows an error and a Retry, not "loading", and Retry recovers', async () => {
      await ready();
      openFail = true;
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: ['admin-reports'] });
      });

      expect(await screen.findByText(/Couldn't refresh the open reports/)).toBeInTheDocument();
      expect(screen.queryByText(/Loading every open report/)).not.toBeInTheDocument();
      expect(button('Already fixed')).toBeDisabled();

      openFail = false;
      fireEvent.click(button('Retry'));

      await waitFor(() => expect(button('Already fixed')).toBeEnabled());
      expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument();
    });
  });

  describe('W-3: the live status picks the action', () => {
    function withStatus(status: string) {
      openPages.first = {
        data: reports(3).map((report) => ({ ...report, event: liveEvent(status) })),
        cursor: null,
      };
    }

    it('will not cancel an unpublished listing (that would publish it), and offers to resolve as unpublished', async () => {
      withStatus('DRAFT');
      await ready();

      expect(button('Actually cancelled')).toBeDisabled();
      expect(screen.getByText(/cancelling would make it public/)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Spam or scam: unpublish' })).toBeNull();

      fireEvent.click(button('Resolve as unpublished'));
      expect(within(dialog()).queryByText(/notified/)).not.toBeInTheDocument();
      fireEvent.click(inDialog('Resolve as unpublished'));

      await waitFor(() => expect(calls).toEqual(['RESOLVE']));
      expect(resolveBodies()[0]?.resolution).toBe('EVENT_UNPUBLISHED');
      expect(eventPatches()).toHaveLength(0);
    });

    it('skips the PATCH for an already cancelled listing and does not promise notifications', async () => {
      withStatus('CANCELLED');
      await ready();

      expect(screen.queryByRole('button', { name: 'Actually cancelled' })).toBeNull();
      fireEvent.click(button('Resolve as cancelled'));
      expect(within(dialog()).queryByText(/notified/)).not.toBeInTheDocument();
      fireEvent.click(inDialog('Resolve as cancelled'));

      await waitFor(() => expect(calls).toEqual(['RESOLVE']));
      expect(resolveBodies()[0]?.resolution).toBe('EVENT_CANCELLED');
      expect(eventPatches()).toHaveLength(0);
    });

    it('still unpublishes a published listing with a PATCH first', async () => {
      await ready();
      expect(screen.queryByRole('button', { name: 'Resolve as unpublished' })).toBeNull();
      expect(button('Actually cancelled')).toBeEnabled();
    });
  });

  describe('W-4: what a failed PATCH claims', () => {
    it('on a 5xx says the outcome is unknown, never "not changed", and re-clicking is allowed', async () => {
      patchReply = () => error(500, 'boom');
      await ready();
      fireEvent.click(button('Actually cancelled'));
      fireEvent.click(inDialog('Cancel listing and resolve'));

      const text = await within(dialog()).findByText(/may or may not have been changed/);
      expect(text).toHaveTextContent("check the listing's status before trying again");
      expect(within(dialog()).queryByText(/was not changed/)).not.toBeInTheDocument();
      expect(resolveBodies()).toHaveLength(0);

      fireEvent.click(inDialog('Cancel listing and resolve'));
      await waitFor(() => expect(calls).toEqual(['PATCH', 'PATCH']));
    });

    it('on a network error says the outcome is unknown too', async () => {
      patchReply = () => Promise.reject(new Error('Network Error'));
      await ready();
      fireEvent.click(button('Actually cancelled'));
      fireEvent.click(inDialog('Cancel listing and resolve'));

      expect(
        await within(dialog()).findByText(/may or may not have been changed/),
      ).toBeInTheDocument();
      expect(resolveBodies()).toHaveLength(0);
    });

    it('the listing-changed note appears when the PATCH worked but 0 reports were closed', async () => {
      resolveReplies = [() => [200, { data: { resolvedCount: 0, reportIds: [] } }]];
      await ready();
      fireEvent.click(button('Actually cancelled'));
      fireEvent.click(inDialog('Cancel listing and resolve'));

      expect(
        await screen.findByText(/The listing was changed, but no reports were closed/),
      ).toBeInTheDocument();
    });

    it('says plainly that nothing changed when a plain resolve closes 0', async () => {
      resolveReplies = [() => [200, { data: { resolvedCount: 0, reportIds: [] } }]];
      await ready();
      fireEvent.click(button('Already fixed'));
      fireEvent.click(inDialog('Resolve'));

      const note = await screen.findByText(/No reports were closed/);
      expect(note).not.toHaveTextContent('listing was changed');
    });
  });

  describe('the live venue while loading', () => {
    it('shows Loading, with no change mark, until the event loads; then marks the venue', async () => {
      const hold = gate();
      eventGate = hold.promise;
      openPages.first = {
        data: [
          makeReport(1, {
            eventSnapshot: {
              title: 'Live Title',
              startsAt: '2026-12-01T00:00:00.000Z',
              status: 'PUBLISHED',
              venueId: '33333333-3333-4333-8333-333333333333',
              venueName: 'Old Club',
              updatedAt: '2026-10-01T00:00:00.000Z',
            },
          }),
        ],
        cursor: null,
      };
      renderAt();
      await screen.findByText('Reporter 1');

      const venueRow = screen
        .getByRole('rowheader', { name: 'Venue' })
        .closest('tr') as HTMLElement;
      expect(within(venueRow).getByText('Loading...')).toBeInTheDocument();
      expect(screen.queryByText('(changed)')).not.toBeInTheDocument();

      await act(async () => hold.release());

      await waitFor(() => expect(within(venueRow).getByText('(changed)')).toBeInTheDocument());
      expect(within(venueRow).getByText('Club')).toBeInTheDocument();
    });
  });

  describe('merge direction', () => {
    function duplicates(...targets: string[]) {
      openPages.first = {
        data: targets.map((target, index) =>
          makeReport(index + 1, { reason: 'DUPLICATE', duplicateOfEventId: target }),
        ),
        cursor: null,
      };
    }

    it('offers no keep-the-other action without a DUPLICATE report naming another event', async () => {
      await ready();
      expect(screen.queryByRole('button', { name: /Keep the other listing/ })).toBeNull();
    });

    it('keep this listing: the modal asks which duplicate to merge in', async () => {
      duplicates(OTHER_EVENT_ID);
      await ready();
      fireEvent.click(button('Duplicate: merge'));

      expect(await screen.findByText(/Merge into "Live Title"/)).toBeInTheDocument();
      expect(screen.getByText(/Search for the duplicate event to merge in/)).toBeInTheDocument();
    });

    it('keep the other listing: merges this one into it, once per target, then goes to its reports', async () => {
      duplicates(OTHER_EVENT_ID, OTHER_EVENT_ID.toUpperCase());
      await ready();

      const keep = await screen.findByRole('button', {
        name: 'Keep the other listing: Other Title (PUBLISHED)',
      });
      expect(screen.getAllByRole('button', { name: /Keep the other listing/ })).toHaveLength(1);
      fireEvent.click(keep);

      expect(await screen.findByText(/Merge into "Other Title"/)).toBeInTheDocument();
      expect(screen.getByText('Live Title', { selector: 'strong' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Merge events' }));

      await waitFor(() =>
        expect(apiMock.history.post.some((r) => r.url === '/admin/events/merge')).toBe(true),
      );
      const merge = apiMock.history.post.find((r) => r.url === '/admin/events/merge');
      expect(JSON.parse(merge?.data as string)).toEqual({
        keepEventId: OTHER_EVENT_ID,
        mergeEventId: EVENT_ID,
      });
      expect(await screen.findByText('Reporter 9')).toBeInTheDocument();
      expect(reportGets().some((r) => r.params.eventId === OTHER_EVENT_ID)).toBe(true);
    });

    it('offers one action per distinct target', async () => {
      const third = '99999999-9999-4999-8999-999999999999';
      duplicates(OTHER_EVENT_ID, third);
      await ready();
      await waitFor(() =>
        expect(screen.getAllByRole('button', { name: /Keep the other listing/ })).toHaveLength(2),
      );
    });

    it('a report that names this very event offers nothing', async () => {
      duplicates(EVENT_ID);
      await ready();
      expect(screen.queryByRole('button', { name: /Keep the other listing/ })).toBeNull();
    });

    it('caps the keep-the-other actions at 3, most-named first, and says how many more', async () => {
      const ids = Array.from(
        { length: 40 },
        (_, n) => `aaaaaaaa-0000-4000-8000-${String(n + 1).padStart(12, '0')}`,
      );
      const popular = ids[39] as string;
      openPages.first = {
        data: [
          // Named twice, by the two NEWEST reports: ranking by count puts it first, while ranking by the
          // earliest report would leave it out (the 39 single-named ones are all older).
          makeReport(1, { reason: 'DUPLICATE', duplicateOfEventId: popular }),
          makeReport(2, { reason: 'DUPLICATE', duplicateOfEventId: popular }),
          ...ids
            .slice(0, 39)
            .map((target, index) =>
              makeReport(index + 3, { reason: 'DUPLICATE', duplicateOfEventId: target }),
            ),
        ],
        cursor: null,
      };
      renderAt();
      await screen.findByText('Reporter 1');
      await waitFor(() =>
        expect(screen.getAllByRole('button', { name: /Keep the other listing/ })).toHaveLength(3),
      );
      await waitFor(() => expect(screen.getByText('+37 more listings named')).toBeInTheDocument());

      const lookups = () =>
        apiMock.history.get.filter((r) => /\/admin\/events\/[0-9a-f-]+$/.test(r.url ?? ''));
      // The page's own event plus three titles, however many are named.
      await waitFor(() => expect(lookups()).toHaveLength(4));
      const asked = lookups().map((r) => r.url);
      expect(asked).toContain(`/admin/events/${popular}`);
      // No target is asked for twice.
      expect(new Set(asked).size).toBe(4);
      // The most-named one is rendered first.
      const buttons = screen.getAllByRole('button', { name: /Keep the other listing/ });
      expect(buttons[0]).toHaveTextContent('Listing 0040');

      // A refocus adds none: lookups never refetch by themselves.
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      const targetLookups = lookups().filter((r) => r.url !== `/admin/events/${EVENT_ID}`);
      expect(targetLookups).toHaveLength(3);
    });

    it('breaks a tie between equally named listings by the earliest report', async () => {
      const ids = Array.from(
        { length: 5 },
        (_, n) => `bbbbbbbb-0000-4000-8000-${String(n + 1).padStart(12, '0')}`,
      );
      // makeReport(n): the higher n, the older the report. So ids[4] (report 5) is the earliest.
      openPages.first = {
        data: ids.map((target, index) =>
          makeReport(index + 1, { reason: 'DUPLICATE', duplicateOfEventId: target }),
        ),
        cursor: null,
      };
      renderAt();
      await screen.findByText('Reporter 1');
      const asked = () =>
        apiMock.history.get
          .map((r) => r.url ?? '')
          .filter((url) => url.startsWith('/admin/events/bbbbbbbb'));
      await waitFor(() => expect(asked()).toHaveLength(3));
      expect(new Set(asked())).toEqual(
        new Set([ids[4], ids[3], ids[2]].map((id) => `/admin/events/${id}`)),
      );
      expect(screen.getByText('+2 more listings named')).toBeInTheDocument();
    });

    it('keeps the action off while the other listing loads, and after it fails to load', async () => {
      const hold = gate();
      eventGate = hold.promise;
      duplicates(OTHER_EVENT_ID);
      renderAt();
      await screen.findByText('Reporter 1');
      expect(screen.getByRole('button', { name: 'Keep the other listing' })).toBeDisabled();
      await act(async () => hold.release());
      expect(
        await screen.findByRole('button', { name: /Keep the other listing: Other Title/ }),
      ).toBeEnabled();
    });

    it('a failed lookup leaves the action disabled and labelled, so no warning can be skipped', async () => {
      otherFails = true;
      duplicates(OTHER_EVENT_ID);
      await ready();
      const button = await screen.findByRole('button', {
        name: "Keep the other listing (couldn't load)",
      });
      expect(button).toBeDisabled();
    });

    it('Duplicate: merge warns when this listing is a draft', async () => {
      openPages.first = {
        data: reports(3).map((report) => ({ ...report, event: liveEvent('DRAFT') })),
        cursor: null,
      };
      await ready();
      fireEvent.click(button('Duplicate: merge'));
      expect(await screen.findByText(/unpublished draft/)).toBeInTheDocument();
    });

    it('Duplicate: merge warns when this listing is cancelled', async () => {
      openPages.first = {
        data: reports(3).map((report) => ({ ...report, event: liveEvent('CANCELLED') })),
        cursor: null,
      };
      await ready();
      fireEvent.click(button('Duplicate: merge'));
      expect(await screen.findByText(/is cancelled/)).toBeInTheDocument();
    });

    it('does not retry a failed title lookup', async () => {
      duplicates(OTHER_EVENT_ID);
      otherFails = true;
      await ready();
      await screen.findByRole('button', { name: "Keep the other listing (couldn't load)" });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 50));
      });
      expect(
        apiMock.history.get.filter((r) => r.url === `/admin/events/${OTHER_EVENT_ID}`),
      ).toHaveLength(1);
    });

    it.each([
      ['DRAFT', /unpublished draft.*public page disappears/],
      ['CANCELLED', /cancelled.*saved the merged listing get a "cancelled" notice/],
    ])(
      "shows the other listing's status (%s) and warns, without blocking the merge",
      async (status, warning) => {
        otherStatus = status;
        duplicates(OTHER_EVENT_ID);
        await ready();

        fireEvent.click(
          await screen.findByRole('button', {
            name: `Keep the other listing: Other Title (${status})`,
          }),
        );

        expect(await within(dialog()).findByText(warning)).toBeInTheDocument();
        expect(inDialog('Cancel')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Merge events' }));
        await waitFor(() =>
          expect(apiMock.history.post.some((r) => r.url === '/admin/events/merge')).toBe(true),
        );
      },
    );

    it('shows no warning when the other listing is published', async () => {
      duplicates(OTHER_EVENT_ID);
      await ready();
      fireEvent.click(
        await screen.findByRole('button', { name: /Keep the other listing: Other Title/ }),
      );
      await screen.findByText(/Merge into "Other Title"/);
      expect(screen.queryByText(/Warning:/)).not.toBeInTheDocument();
    });

    it('stays here, without redirecting, when the admin swaps in a third listing', async () => {
      const third = '77777777-7777-4777-8777-777777777777';
      apiMock.onGet('/admin/events').reply(200, {
        data: [
          {
            id: third,
            title: 'Third Listing',
            startsAt: '2026-12-02T00:00:00.000Z',
            venue: null,
          },
        ],
        cursor: null,
      });
      duplicates(OTHER_EVENT_ID);
      await ready();
      fireEvent.click(
        await screen.findByRole('button', { name: /Keep the other listing: Other Title/ }),
      );
      await screen.findByText(/Merge into "Other Title"/);

      fireEvent.click(screen.getByRole('button', { name: 'Choose a different event' }));
      fireEvent.change(screen.getByPlaceholderText('Search events by title'), {
        target: { value: 'third' },
      });
      fireEvent.click(await screen.findByRole('button', { name: /Third Listing/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Merge events' }));

      await waitFor(() =>
        expect(apiMock.history.post.some((r) => r.url === '/admin/events/merge')).toBe(true),
      );
      const merge = apiMock.history.post.find((r) => r.url === '/admin/events/merge');
      expect(JSON.parse(merge?.data as string)).toEqual({
        keepEventId: OTHER_EVENT_ID,
        mergeEventId: third,
      });
      expect(
        await screen.findByText('Merged the selected listing into Other Title.'),
      ).toBeInTheDocument();
      expect(screen.queryByText(/Duplicate reports that named the merged listing/)).toBeNull();
      // Still on this listing: its reports are shown and the other's are not.
      expect(screen.getByText('Reporter 1')).toBeInTheDocument();
      expect(screen.queryByText('Reporter 9')).not.toBeInTheDocument();
    });
  });
});
