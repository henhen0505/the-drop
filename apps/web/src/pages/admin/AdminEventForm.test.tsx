import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import AdminEventForm from './AdminEventForm';

// The pickers talk to search endpoints of their own; swap them for stubs that expose just the
// onChange behavior the form depends on.
vi.mock('../../components/admin/AdminArtistPicker', () => ({
  AdminArtistPicker: ({
    selected,
    onChange,
  }: {
    selected: { id: string; name: string }[];
    onChange: (value: { id: string; name: string }[]) => void;
  }) => (
    <div>
      <span data-testid="artists">{selected.map((artist) => artist.id).join(',')}</span>
      <button type="button" onClick={() => onChange([...selected].reverse())}>
        Reverse artists
      </button>
    </div>
  ),
}));

vi.mock('../../components/admin/AdminGenrePicker', () => ({
  AdminGenrePicker: ({
    selectedIds,
    onChange,
  }: {
    selectedIds: string[];
    onChange: (value: string[]) => void;
  }) => (
    <div>
      <span data-testid="genres">{selectedIds.join(',')}</span>
      <button type="button" onClick={() => onChange([...selectedIds].reverse())}>
        Reverse genres
      </button>
    </div>
  ),
}));

vi.mock('../../components/submissions/VenuePicker', () => ({
  VenuePicker: ({
    value,
    onChange,
  }: {
    value: { venueId: string | null };
    onChange: (value: {
      mode: 'search';
      venueId: string | null;
      venueNameRaw: string;
      venueAddressRaw: string;
    }) => void;
  }) => (
    <div data-testid="venue-picker">
      <span data-testid="venue-id">{value.venueId ?? ''}</span>
      <button
        type="button"
        onClick={() =>
          onChange({ mode: 'search', venueId: 'v2', venueNameRaw: 'Other', venueAddressRaw: '' })
        }
      >
        Pick venue
      </button>
      <button
        type="button"
        onClick={() =>
          onChange({ mode: 'search', venueId: null, venueNameRaw: '', venueAddressRaw: '' })
        }
      >
        Type in venue search
      </button>
    </div>
  ),
}));

const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_EVENT_ID = '22222222-2222-4222-8222-222222222222';
const A1 = 'a1';
const A2 = 'a2';
const G1 = 'g1';
const G2 = 'g2';

function detail(overrides: Record<string, unknown> = {}) {
  return {
    id: EVENT_ID,
    title: 'Knock2 at the Mirage',
    slug: 'knock2',
    description: 'Bass all night.',
    imageUrl: null,
    startsAt: '2026-10-17T22:00:00.000Z',
    endsAt: null,
    timezone: 'America/New_York',
    status: 'PUBLISHED',
    venue: { id: 'v1', name: 'The Mirage', slug: 'the-mirage', city: 'Brooklyn', state: 'NY' },
    artists: [
      { id: A1, name: 'One' },
      { id: A2, name: 'Two' },
    ],
    genres: [
      { id: G1, name: 'House' },
      { id: G2, name: 'Techno' },
    ],
    ageRestriction: null,
    doorTime: null,
    reentryPolicy: null,
    bagPolicy: null,
    prohibitedItems: null,
    dressCode: null,
    primarySource: 'TICKETMASTER',
    confidence: 'TRUSTED_SOURCE',
    fieldProvenance: {},
    lastVerifiedAt: null,
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    sources: [],
    ...overrides,
  };
}

describe('AdminEventForm', () => {
  let apiMock: MockAdapter;
  let queryClient: QueryClient;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    apiMock.restore();
  });

  function renderAt(path: string) {
    render(
      <MemoryRouter initialEntries={[path]}>
        <QueryClientProvider client={queryClient}>
          <Link to={`/admin/events/${OTHER_EVENT_ID}/edit`}>go to other event</Link>
          <Routes>
            <Route path="/admin/events/new" element={<AdminEventForm />} />
            <Route path="/admin/events/:id/edit" element={<AdminEventForm />} />
            <Route path="/admin/events" element={<p>Event list</p>} />
          </Routes>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  async function openEdit() {
    renderAt(`/admin/events/${EVENT_ID}/edit`);
    await screen.findByDisplayValue('Knock2 at the Mirage');
  }

  /** GETs of the event itself; the open-reports banner makes its own GET under /admin/reports. */
  const eventGets = () =>
    apiMock.history.get.filter((request) => request.url?.startsWith('/admin/events'));
  const labelled = (text: string) => screen.getByLabelText(text) as HTMLInputElement;
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  const patchBody = (index = 0) =>
    JSON.parse(apiMock.history.patch[index]?.data as string) as Record<string, unknown>;

  describe('edit', () => {
    it('shows not-found for a 404', async () => {
      apiMock
        .onGet(`/admin/events/${EVENT_ID}`)
        .reply(404, { error: { code: 'NOT_FOUND', message: 'Event not found' } });
      renderAt(`/admin/events/${EVENT_ID}/edit`);

      await screen.findByText('Event not found');
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it('offers a retry instead of not-found when the load fails for another reason', async () => {
      apiMock
        .onGet(`/admin/events/${EVENT_ID}`)
        .replyOnce(500, { error: { code: 'INTERNAL', message: 'boom' } })
        .onGet(`/admin/events/${EVENT_ID}`)
        .reply(200, { data: detail() });
      renderAt(`/admin/events/${EVENT_ID}/edit`);

      await screen.findByText("Couldn't load this event");
      expect(screen.queryByText('Event not found')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await screen.findByDisplayValue('Knock2 at the Mirage');
    });

    it('does not call the API for an id that is not a UUID', () => {
      renderAt('/admin/events/not-a-uuid/edit');

      expect(screen.getByText('Event not found')).toBeInTheDocument();
      expect(apiMock.history.get).toHaveLength(0);
    });

    it('remounts for another event: typed edits and the baseline do not carry over', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock
        .onGet(`/admin/events/${OTHER_EVENT_ID}`)
        .reply(200, { data: detail({ id: OTHER_EVENT_ID, title: 'Other Event' }) });
      await openEdit();
      fireEvent.change(labelled('Title'), { target: { value: 'Typed for the first' } });

      // A message from the first event's form must not follow the admin to the second.
      fireEvent.change(labelled('Title'), { target: { value: 'Knock2 at the Mirage' } });
      save();
      await screen.findByText('No changes to save.');
      fireEvent.change(labelled('Title'), { target: { value: 'Typed for the first' } });

      fireEvent.click(screen.getByRole('link', { name: 'go to other event' }));
      expect(screen.queryByText('No changes to save.')).not.toBeInTheDocument();

      await screen.findByDisplayValue('Other Event');
      expect(screen.queryByDisplayValue('Typed for the first')).not.toBeInTheDocument();
      // Nothing dirty: saving the second event is a no-op, not a send of the first one's edit.
      save();
      await screen.findByText('No changes to save.');
      expect(apiMock.history.patch).toHaveLength(0);
    });

    it('links to the open reports when the event has some', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onGet('/admin/reports').reply(200, { data: [{ id: 'r1' }], cursor: null });
      await openEdit();

      const link = await screen.findByRole('link', { name: 'Review them' });
      expect(link).toHaveAttribute('href', `/admin/reports/${EVENT_ID}`);
      const request = apiMock.history.get.find((entry) => entry.url === '/admin/reports');
      expect(request?.params).toEqual({ eventId: EVENT_ID, status: 'OPEN', limit: 1 });
    });

    it('shows no banner when the event has no open reports', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onGet('/admin/reports').reply(200, { data: [], cursor: null });
      await openEdit();

      await waitFor(() =>
        expect(apiMock.history.get.some((entry) => entry.url === '/admin/reports')).toBe(true),
      );
      expect(screen.queryByText('Review them')).not.toBeInTheDocument();
    });

    it('sends only the dirty fields plus expectedUpdatedAt', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Title'), { target: { value: 'Knock2 Live' } });
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({
        title: 'Knock2 Live',
        expectedUpdatedAt: '2026-09-01T00:00:00.000Z',
      });
      await screen.findByText('Event list');
    });

    it('sends null for a blanked field', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Description'), { target: { value: '   ' } });
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      const body = patchBody();
      expect(body).toHaveProperty('description', null);
      expect(Object.keys(body).sort()).toEqual(['description', 'expectedUpdatedAt']);
    });

    it('does not treat an untouched empty field as a clear', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Title'), { target: { value: 'Renamed' } });
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).not.toHaveProperty('imageUrl');
      expect(patchBody()).not.toHaveProperty('endsAt');
      expect(patchBody()).not.toHaveProperty('doorTime');
    });

    it('detects an artist reorder (billing order) and sends the new order', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      fireEvent.click(screen.getByRole('button', { name: 'Reverse artists' }));
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({
        artistIds: [A2, A1],
        expectedUpdatedAt: '2026-09-01T00:00:00.000Z',
      });
    });

    it('does not treat a genre reorder as a change', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      fireEvent.click(screen.getByRole('button', { name: 'Reverse genres' }));
      save();

      await screen.findByText('No changes to save.');
      expect(apiMock.history.patch).toHaveLength(0);
    });

    it('on STALE: reloads, keeps the admin edits over the fresh values, and needs a second save', async () => {
      apiMock
        .onGet(`/admin/events/${EVENT_ID}`)
        .replyOnce(200, { data: detail() })
        .onGet(`/admin/events/${EVENT_ID}`)
        .reply(200, {
          data: detail({
            description: 'Synced description.',
            updatedAt: '2026-09-02T00:00:00.000Z',
          }),
        });
      apiMock
        .onPatch(`/admin/events/${EVENT_ID}`)
        .replyOnce(409, {
          error: {
            code: 'CONFLICT',
            message: 'Event was changed since it was loaded',
            details: { reason: 'STALE', updatedAt: '2026-09-02T00:00:00.000Z' },
          },
        })
        .onPatch(`/admin/events/${EVENT_ID}`)
        .reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Title'), { target: { value: 'Knock2 Live' } });
      save();

      await screen.findByRole('status');
      expect(screen.getByRole('status')).toHaveTextContent(/changed since you opened it/i);
      expect(screen.queryByText('Event was changed since it was loaded')).toBeNull();
      // The admin's edit survives; the field they did not touch took the server's new value.
      expect(labelled('Title').value).toBe('Knock2 Live');
      expect(labelled('Description').value).toBe('Synced description.');
      expect(apiMock.history.patch).toHaveLength(1);
      expect(screen.queryByText('Event list')).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      expect(patchBody(1)).toEqual({
        title: 'Knock2 Live',
        expectedUpdatedAt: '2026-09-02T00:00:00.000Z',
      });
      await screen.findByText('Event list');
    });

    it('on STALE: highlights an edited field the server also changed', async () => {
      apiMock
        .onGet(`/admin/events/${EVENT_ID}`)
        .replyOnce(200, { data: detail() })
        .onGet(`/admin/events/${EVENT_ID}`)
        .reply(200, {
          data: detail({ title: 'Knock2 (synced)', updatedAt: '2026-09-02T00:00:00.000Z' }),
        });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(409, {
        error: {
          code: 'CONFLICT',
          message: 'stale',
          details: { reason: 'STALE', updatedAt: '2026-09-02T00:00:00.000Z' },
        },
      });
      await openEdit();

      fireEvent.change(labelled('Title'), { target: { value: 'Knock2 Live' } });
      save();

      const notice = await screen.findByRole('status');
      expect(notice).toHaveTextContent(/highlighted: Title/);
      expect(labelled('Title').value).toBe('Knock2 Live');
    });

    it('keeps what the admin typed when a background refetch returns changed data, and does not reseed the baseline', async () => {
      // An older copy sits in the cache from an earlier visit.
      queryClient.setQueryData(['admin-event', EVENT_ID], detail({ title: 'Old cached title' }));
      apiMock
        .onGet(`/admin/events/${EVENT_ID}`)
        .replyOnce(200, { data: detail() })
        .onGet(`/admin/events/${EVENT_ID}`)
        .reply(200, {
          data: detail({ title: 'Changed on server', updatedAt: '2026-09-05T00:00:00.000Z' }),
        });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Title'), { target: { value: 'Typed by admin' } });
      await act(async () => {
        await queryClient.refetchQueries({ queryKey: ['admin-event', EVENT_ID] });
      });

      expect(eventGets()).toHaveLength(2);
      expect(labelled('Title').value).toBe('Typed by admin');
      save();
      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({
        title: 'Typed by admin',
        expectedUpdatedAt: '2026-09-01T00:00:00.000Z',
      });
    });

    it('does not send startsAt/endsAt for an untouched event whose times have seconds', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, {
        data: detail({ startsAt: '2026-10-17T22:00:30.000Z', endsAt: '2026-10-18T03:30:45.000Z' }),
      });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Title'), { target: { value: 'Renamed' } });
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({
        title: 'Renamed',
        expectedUpdatedAt: '2026-09-01T00:00:00.000Z',
      });
    });

    it('sends no timezone for a venue-only change with a blank timezone', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Timezone (IANA)'), { target: { value: '' } });
      fireEvent.click(screen.getByRole('button', { name: 'Pick venue' }));
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({
        venueId: 'v2',
        expectedUpdatedAt: '2026-09-01T00:00:00.000Z',
      });
    });

    it('sends no timezone when the admin blanks it and edits something else', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Timezone (IANA)'), { target: { value: '' } });
      fireEvent.change(labelled('Title'), { target: { value: 'Renamed' } });
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).not.toHaveProperty('timezone');
      expect(patchBody()).toHaveProperty('title', 'Renamed');
    });

    it('shows a keep-current hint on the timezone field', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      screen.getByText('Leave blank to keep the current timezone.');
    });

    it('treats an unpicked venue search as unchanged', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      fireEvent.click(screen.getByRole('button', { name: 'Type in venue search' }));
      fireEvent.change(labelled('Title'), { target: { value: 'Renamed' } });
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).not.toHaveProperty('venueId');
    });

    it('sends venueId null only after Remove venue', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      fireEvent.click(screen.getByRole('button', { name: 'Remove venue' }));
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({
        venueId: null,
        expectedUpdatedAt: '2026-09-01T00:00:00.000Z',
      });
    });

    it('keeps a venue removal across a STALE rebase and resends it with the new updatedAt', async () => {
      apiMock
        .onGet(`/admin/events/${EVENT_ID}`)
        .replyOnce(200, { data: detail() })
        .onGet(`/admin/events/${EVENT_ID}`)
        .reply(200, {
          data: detail({ title: 'Synced', updatedAt: '2026-09-02T00:00:00.000Z' }),
        });
      apiMock
        .onPatch(`/admin/events/${EVENT_ID}`)
        .replyOnce(409, {
          error: {
            code: 'CONFLICT',
            message: 'stale',
            details: { reason: 'STALE', updatedAt: '2026-09-02T00:00:00.000Z' },
          },
        })
        .onPatch(`/admin/events/${EVENT_ID}`)
        .reply(200, { data: detail() });
      await openEdit();

      fireEvent.click(screen.getByRole('button', { name: 'Remove venue' }));
      save();

      await screen.findByRole('status');
      expect(screen.getByText('The venue will be removed when you save.')).toBeInTheDocument();
      expect(screen.getByTestId('venue-id').textContent).toBe('');

      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      expect(patchBody(1)).toEqual({
        venueId: null,
        expectedUpdatedAt: '2026-09-02T00:00:00.000Z',
      });
    });

    it('sends the id of a selected venue', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      await openEdit();

      fireEvent.click(screen.getByRole('button', { name: 'Pick venue' }));
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toHaveProperty('venueId', 'v2');
    });

    it('disables the fields while a save is in flight', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(
        () =>
          new Promise((resolve) => {
            setTimeout(() => resolve([200, { data: detail() }]), 100);
          }),
      );
      await openEdit();

      fireEvent.change(labelled('Title'), { target: { value: 'Renamed' } });
      save();

      await waitFor(() => expect(labelled('Title')).toBeDisabled());
      await screen.findByText('Event list');
    });

    it('disables the fields while a stale save is being rebased', async () => {
      apiMock
        .onGet(`/admin/events/${EVENT_ID}`)
        .replyOnce(200, { data: detail() })
        .onGet(`/admin/events/${EVENT_ID}`)
        .reply(
          () =>
            new Promise((resolve) => {
              setTimeout(
                () => resolve([200, { data: detail({ updatedAt: '2026-09-02T00:00:00.000Z' }) }]),
                150,
              );
            }),
        );
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(409, {
        error: {
          code: 'CONFLICT',
          message: 'stale',
          details: { reason: 'STALE', updatedAt: '2026-09-02T00:00:00.000Z' },
        },
      });
      await openEdit();

      fireEvent.change(labelled('Title'), { target: { value: 'Renamed' } });
      save();

      await waitFor(() => expect(labelled('Title')).toBeDisabled());
      await screen.findByRole('status');
      expect(labelled('Title')).not.toBeDisabled();
    });

    it('on STALE with a failed reload: keeps the edits and the old baseline, and says so', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).replyOnce(200, { data: detail() });
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(500, {
        error: { code: 'INTERNAL_ERROR', message: 'boom' },
      });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(409, {
        error: {
          code: 'CONFLICT',
          message: 'stale',
          details: { reason: 'STALE', updatedAt: '2026-09-02T00:00:00.000Z' },
        },
      });
      await openEdit();

      fireEvent.change(labelled('Title'), { target: { value: 'Knock2 Live' } });
      save();

      await screen.findByText(/load the latest version/);
      expect(screen.queryByRole('status')).toBeNull();
      expect(labelled('Title').value).toBe('Knock2 Live');

      save();
      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      expect(patchBody(1)).toEqual({
        title: 'Knock2 Live',
        expectedUpdatedAt: '2026-09-01T00:00:00.000Z',
      });
    });

    it('on STALE where the reload returns a copy older than the 409 reported: treats it as a failed reload', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(409, {
        error: {
          code: 'CONFLICT',
          message: 'stale',
          details: { reason: 'STALE', updatedAt: '2026-09-02T00:00:00.000Z' },
        },
      });
      await openEdit();

      fireEvent.change(labelled('Title'), { target: { value: 'Knock2 Live' } });
      save();

      await screen.findByText(/load the latest version/);
      expect(screen.queryByRole('status')).toBeNull();
      expect(labelled('Title').value).toBe('Knock2 Live');
    });

    it('shows other 409s as ordinary errors, without reloading', async () => {
      apiMock.onGet(`/admin/events/${EVENT_ID}`).reply(200, { data: detail() });
      apiMock.onPatch(`/admin/events/${EVENT_ID}`).reply(409, {
        error: { code: 'CONFLICT', message: 'Something else', details: { reason: 'OTHER' } },
      });
      await openEdit();

      fireEvent.change(labelled('Title'), { target: { value: 'Knock2 Live' } });
      save();

      await screen.findByText('Something else');
      expect(eventGets()).toHaveLength(1);
    });
  });

  describe('create', () => {
    async function fillAndCreate(timezone?: string) {
      renderAt('/admin/events/new');
      fireEvent.change(labelled('Title'), { target: { value: 'New Event' } });
      fireEvent.change(labelled('Starts at'), { target: { value: '2026-10-17T22:00' } });
      if (timezone) fireEvent.change(labelled('Timezone (IANA)'), { target: { value: timezone } });
      fireEvent.click(screen.getByRole('button', { name: 'Create event' }));
      await waitFor(() => expect(apiMock.history.post).toHaveLength(1));
      return JSON.parse(apiMock.history.post[0]?.data as string) as Record<string, unknown>;
    }

    it('suggests the public age filter values and stays free text', () => {
      renderAt('/admin/events/new');
      const input = labelled('Age restriction');
      const list = document.getElementById(input.getAttribute('list') ?? '');
      expect(list?.tagName).toBe('DATALIST');
      expect(Array.from(list?.querySelectorAll('option') ?? []).map((o) => o.value)).toEqual([
        'All Ages',
        '18+',
        '21+',
      ]);
      fireEvent.change(input, { target: { value: 'Under 12' } });
      expect(input.value).toBe('Under 12');
    });

    it('starts with an empty timezone labelled as following the venue, and omits it when blank', async () => {
      apiMock.onPost('/admin/events').reply(201, { data: detail() });
      renderAt('/admin/events/new');
      expect(labelled('Timezone (IANA)').value).toBe('');
      expect(screen.getByPlaceholderText("Use the venue's timezone")).toBeInTheDocument();
      screen.getByText("Leave blank to use the venue's timezone.");

      fireEvent.change(labelled('Title'), { target: { value: 'New Event' } });
      fireEvent.change(labelled('Starts at'), { target: { value: '2026-10-17T22:00' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create event' }));

      await waitFor(() => expect(apiMock.history.post).toHaveLength(1));
      const body = JSON.parse(apiMock.history.post[0]?.data as string) as Record<string, unknown>;
      expect(body).not.toHaveProperty('timezone');
      expect(body).toHaveProperty('title', 'New Event');
    });

    it('sends the timezone when the admin types one', async () => {
      apiMock.onPost('/admin/events').reply(201, { data: detail() });

      const body = await fillAndCreate('America/Chicago');

      expect(body).toHaveProperty('timezone', 'America/Chicago');
    });
  });
});
