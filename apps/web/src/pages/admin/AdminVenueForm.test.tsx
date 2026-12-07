import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import AdminVenueForm from './AdminVenueForm';

const VENUE_ID = '11111111-1111-4111-8111-111111111111';
const SECOND_ID = '22222222-2222-4222-8222-222222222222';
const URL = `/admin/venues/${VENUE_ID}`;
const MICROS = '2026-11-12T10:00:00.123456Z';
const MICROS_2 = '2026-11-12T10:05:00.654321Z';
const MICROS_3 = '2026-11-12T10:09:00.999999Z';

function detail(overrides: Record<string, unknown> = {}) {
  return {
    id: VENUE_ID,
    name: 'Brooklyn Mirage',
    slug: 'brooklyn-mirage',
    address: '140 Stewart Ave',
    city: 'Brooklyn',
    state: 'NY',
    country: 'US',
    postalCode: '11237',
    latitude: 40.7,
    longitude: -73.9,
    timezone: 'America/New_York',
    capacity: 6000,
    venueType: 'Outdoor',
    imageUrl: null,
    typicalAgeRestriction: '18+',
    typicalBagPolicy: null,
    ticketmasterId: 'KovZpZA',
    seatgeekId: null,
    primarySource: 'TICKETMASTER',
    sourceUrl: null,
    confidence: 'TRUSTED_SOURCE',
    fieldProvenance: { name: 'TICKETMASTER', address: 'TICKETMASTER' },
    lockedFields: [],
    eventCount: 3,
    upcomingEventCount: 1,
    submissionCount: 0,
    lastVerifiedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: MICROS,
    ...overrides,
  };
}

function conflict(details?: unknown, message = 'conflict') {
  return { error: { code: 'CONFLICT', message, details } };
}

const staleReply = (updatedAt = MICROS_2) => conflict({ reason: 'STALE', updatedAt });

describe('AdminVenueForm', () => {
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
          <Routes>
            <Route path="/admin/venues/new" element={<AdminVenueForm />} />
            <Route path="/admin/venues/:id/edit" element={<AdminVenueForm />} />
            <Route path="/admin/venues" element={<p>Venue list</p>} />
          </Routes>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  async function openEdit() {
    renderAt(`/admin/venues/${VENUE_ID}/edit`);
    await screen.findByDisplayValue('Brooklyn Mirage');
  }

  const labelled = (text: string) => screen.getByLabelText(text) as HTMLInputElement;
  const change = (label: string, value: string) =>
    fireEvent.change(labelled(label), { target: { value } });
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  const create = () => fireEvent.click(screen.getByRole('button', { name: 'Create venue' }));
  const patchBody = (index = 0) =>
    JSON.parse(apiMock.history.patch[index]?.data as string) as Record<string, unknown>;
  const postBody = (index = 0) =>
    JSON.parse(apiMock.history.post[index]?.data as string) as Record<string, unknown>;
  const confirmInDialog = async () => {
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm and save' }));
  };

  describe('edit', () => {
    it('sends only the dirty fields plus expectedUpdatedAt, never an unchanged slug', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Address', '1 New St');
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ address: '1 New St', expectedUpdatedAt: MICROS });
      await screen.findByText('Venue list');
    });

    it('sends expectedUpdatedAt byte-for-byte, with its microseconds', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Venue type', 'Indoor');
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(apiMock.history.patch[0]?.data).toContain(`"expectedUpdatedAt":"${MICROS}"`);
    });

    it('sends a slug only when the admin changed it, and never the read-only ids', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Slug', 'mirage-bk');
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ slug: 'mirage-bk', expectedUpdatedAt: MICROS });
    });

    it('treats a blanked slug and a case-only state edit as no change', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      await openEdit();

      change('Slug', '  ');
      change('State', 'ny');
      save();

      await screen.findByText('No changes to save.');
      expect(apiMock.history.patch).toHaveLength(0);
    });

    it('does not block an unrelated edit on a stored value that fails a newer rule', async () => {
      apiMock.onGet(URL).reply(200, { data: detail({ timezone: 'EST', capacity: 0 }) });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Venue type', 'Indoor');
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ venueType: 'Indoor', expectedUpdatedAt: MICROS });
    });

    it('treats a numerically equal coordinate edit as no change', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      await openEdit();

      change('Latitude', '40.70');
      save();

      await screen.findByText('No changes to save.');
    });

    it('shows read-only ids and counts', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      await openEdit();

      expect(screen.getByText(/Ticketmaster ID: KovZpZA/)).toBeInTheDocument();
      expect(screen.getByText(/Events: 3/)).toBeInTheDocument();
      expect(screen.getByText(/Submissions: 0/)).toBeInTheDocument();
    });
  });

  describe('one-way clears', () => {
    it('asks for confirmation before sending a null, and sends nothing on Cancel', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Address', '   ');
      save();

      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent(/one-way/i);
      expect(dialog).toHaveTextContent(/no way to hand it back/i);
      expect(dialog).toHaveTextContent('Address');
      expect(apiMock.history.patch).toHaveLength(0);

      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(apiMock.history.patch).toHaveLength(0);

      save();
      await confirmInDialog();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ address: null, expectedUpdatedAt: MICROS });
    });

    it('does not ask when nothing is cleared', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Address', '1 New St');
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    it('explains the timezone consequence when the timezone is cleared', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Timezone', '');
      save();

      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent(/default to America\/New_York/);
      await confirmInDialog();
      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ timezone: null, expectedUpdatedAt: MICROS });
    });

    it('clears both coordinates together and says what that does', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Latitude', '');
      change('Longitude', '');
      save();

      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent(/distance/i);
      await confirmInDialog();
      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ latitude: null, longitude: null, expectedUpdatedAt: MICROS });
    });

    it('sends one request when Confirm is clicked twice before React re-renders', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Address', '');
      save();
      const dialog = await screen.findByRole('dialog');
      const confirm = within(dialog).getByRole('button', { name: 'Confirm and save' });
      act(() => {
        fireEvent.click(confirm);
        fireEvent.click(confirm);
      });

      await screen.findByText('Venue list');
      expect(apiMock.history.patch).toHaveLength(1);
    });

    it('sends one request when the form is submitted twice before React re-renders', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Venue type', 'Indoor');
      const form = screen.getByRole('button', { name: 'Save changes' }).closest('form') as Element;
      act(() => {
        fireEvent.submit(form);
        fireEvent.submit(form);
      });

      await screen.findByText('Venue list');
      expect(apiMock.history.patch).toHaveLength(1);
    });

    it('locks the form and focuses Cancel while the confirmation is open', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      await openEdit();

      change('Address', '');
      save();

      const dialog = await screen.findByRole('dialog');
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
      expect(labelled('Address').closest('fieldset')).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    });

    it('sends the body that was confirmed, not what changed behind the dialog', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Timezone', 'America/Chicago');
      save();
      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('America/Chicago');
      change('Timezone', 'America/Denver');
      change('Address', '');
      change('Capacity', '-5');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm and save' }));

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ timezone: 'America/Chicago', expectedUpdatedAt: MICROS });
    });

    it('does not ask again on "Save anyway" for the clears already confirmed', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock
        .onPatch(URL)
        .replyOnce(
          409,
          conflict({ reason: 'DUPLICATE_VENUE', matches: [{ id: 'x', name: 'Mirage' }] }),
        )
        .onPatch(URL)
        .reply(200, { data: detail() });
      await openEdit();

      change('Name', 'Mirage');
      change('Address', '');
      save();
      await confirmInDialog();
      fireEvent.click(await screen.findByRole('button', { name: 'Save anyway' }));

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(patchBody(1)).toEqual({
        name: 'Mirage',
        address: null,
        confirmDuplicate: true,
        expectedUpdatedAt: MICROS,
      });
    });

    it('asks again on "Save anyway" when the set of cleared fields changed', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock
        .onPatch(URL)
        .reply(
          409,
          conflict({ reason: 'DUPLICATE_VENUE', matches: [{ id: 'x', name: 'Mirage' }] }),
        );
      await openEdit();

      change('Name', 'Mirage');
      change('Address', '');
      save();
      await confirmInDialog();
      await screen.findByRole('button', { name: 'Save anyway' });
      change('Postal code', '');
      fireEvent.click(screen.getByRole('button', { name: 'Save anyway' }));

      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('Postal code');
      expect(apiMock.history.patch).toHaveLength(1);
    });
  });

  describe('timezone change', () => {
    it('warns about the cascade inline and in the confirmation, then sends the change', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      expect(screen.queryByText(/also changes the timezone of this venue's events/i)).toBeNull();
      change('Timezone', 'America/Chicago');
      expect(screen.getByText(/also changes the timezone of this venue's events/i)).toBeVisible();
      save();

      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent(/never given a timezone/i);
      expect(apiMock.history.patch).toHaveLength(0);
      await confirmInDialog();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ timezone: 'America/Chicago', expectedUpdatedAt: MICROS });
    });

    it('asks again when the timezone target changes after a retryable conflict', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock
        .onPatch(URL)
        .replyOnce(409, conflict(undefined, 'Another change; retry'))
        .onPatch(URL)
        .reply(200, { data: detail() });
      await openEdit();

      change('Timezone', 'America/Chicago');
      save();
      await confirmInDialog();
      await screen.findByText(/Try saving again/);

      change('Timezone', 'America/Denver');
      save();

      const dialog = await screen.findByRole('dialog');
      expect(dialog).toHaveTextContent('America/Denver');
      expect(apiMock.history.patch).toHaveLength(1);
    });

    it('rejects a timezone that is not an IANA name', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      await openEdit();

      change('Timezone', '+05:00');
      save();

      await screen.findByText(/Timezone: use an IANA name/);
      expect(apiMock.history.patch).toHaveLength(0);
      expect(screen.queryByRole('dialog')).toBeNull();
    });
  });

  describe('rename and city warnings (F2.11)', () => {
    it('warns about dedup scoring and titles on a rename, only while the name is edited', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      await openEdit();

      expect(screen.queryByText(/Renaming this venue/)).toBeNull();
      change('Name', 'Mirage');
      const warning = screen.getByText(/Renaming this venue/);
      expect(warning).toHaveTextContent(/title match/i);
      change('Name', 'Brooklyn Mirage');
      expect(screen.queryByText(/Renaming this venue/)).toBeNull();
    });

    it('adds the duplicate-venue risk only for a venue without a Ticketmaster id', async () => {
      apiMock.onGet(URL).reply(200, { data: detail({ ticketmasterId: null }) });
      await openEdit();

      change('Name', 'Mirage');

      expect(screen.getByText(/Renaming this venue/)).toHaveTextContent(
        /create a second copy of this venue/i,
      );
    });

    it('does not claim the duplicate risk for a Ticketmaster-linked venue', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      await openEdit();

      change('Name', 'Mirage');

      expect(screen.getByText(/Renaming this venue/)).not.toHaveTextContent(/second copy/i);
    });

    it('warns about candidate matching on a city change', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      await openEdit();

      expect(screen.queryByText(/Changing the city/)).toBeNull();
      change('City', 'New York');

      expect(screen.getByText(/Changing the city/)).toHaveTextContent(/old spelling/i);
      expect(screen.getByText(/Changing the city/)).not.toHaveTextContent(/second copy/i);
    });

    it('adds the duplicate-venue risk to a city change for a venue without a Ticketmaster id', async () => {
      apiMock.onGet(URL).reply(200, { data: detail({ ticketmasterId: null }) });
      await openEdit();

      change('City', 'New York');

      expect(screen.getByText(/Changing the city/)).toHaveTextContent(
        /no Ticketmaster ID.*second copy of this venue/i,
      );
    });
  });

  describe('coordinates', () => {
    it('edits a venue whose coordinates are below 1e-6 and sends plain numbers', async () => {
      apiMock.onGet(URL).reply(200, { data: detail({ latitude: 1.5e-7, longitude: -2e-8 }) });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      expect(labelled('Latitude').value).toBe('0.00000015');
      expect(labelled('Longitude').value).toBe('-0.00000002');
      change('Venue type', 'Indoor');
      save();
      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ venueType: 'Indoor', expectedUpdatedAt: MICROS });
    });

    it('sends a changed sub-1e-6 coordinate as a plain number', async () => {
      apiMock.onGet(URL).reply(200, { data: detail({ latitude: 1.5e-7, longitude: -2e-8 }) });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Latitude', '0.0000003');
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ latitude: 3e-7, expectedUpdatedAt: MICROS });
    });

    it('rejects clearing only one coordinate', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      await openEdit();

      change('Latitude', '');
      save();

      await screen.findByText(/enter both latitude and longitude, or neither/i);
      expect(apiMock.history.patch).toHaveLength(0);
    });

    it('rejects out-of-range and non-numeric coordinates', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      await openEdit();

      change('Latitude', '91');
      change('Longitude', 'abc');
      save();

      await screen.findByText(/Latitude: .*-90 and 90/);
      expect(screen.getByText(/Longitude: .*-180 and 180/)).toBeInTheDocument();
      expect(apiMock.history.patch).toHaveLength(0);
    });

    it('sends a changed pair as numbers', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Latitude', '40.71');
      change('Longitude', '-73.95');
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({
        latitude: 40.71,
        longitude: -73.95,
        expectedUpdatedAt: MICROS,
      });
    });

    it('does not reject a (0, 0) pair, which the server accepts', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Latitude', '0');
      change('Longitude', '0');
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
    });
  });

  describe('STALE', () => {
    it('reloads, keeps the edit over fresh values, and the second save uses the new token', async () => {
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail() })
        .onGet(URL)
        .reply(200, { data: detail({ address: 'Synced address', updatedAt: MICROS_2 }) });
      apiMock.onPatch(URL).replyOnce(409, staleReply()).onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Venue type', 'Indoor');
      save();

      expect(await screen.findByRole('status')).toHaveTextContent(/changed since you opened it/i);
      expect(labelled('Venue type').value).toBe('Indoor');
      expect(labelled('Address').value).toBe('Synced address');
      expect(screen.queryByText('Venue list')).toBeNull();

      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      expect(patchBody(1)).toEqual({ venueType: 'Indoor', expectedUpdatedAt: MICROS_2 });
      await screen.findByText('Venue list');
    });

    it('highlights an edited field the server also changed, and drops an edit that now matches', async () => {
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail() })
        .onGet(URL)
        .reply(200, {
          data: detail({ address: 'Server address', venueType: 'Indoor', updatedAt: MICROS_2 }),
        });
      apiMock.onPatch(URL).reply(409, staleReply());
      await openEdit();

      change('Address', 'My address');
      change('Venue type', 'Indoor');
      save();

      expect(await screen.findByRole('status')).toHaveTextContent(/highlighted: Address/);
      expect(labelled('Address').value).toBe('My address');
      // venueType already equals the server's new value, so it is no longer an edit.
      change('Address', 'Server address');
      save();
      await screen.findByText('No changes to save.');
    });

    it('highlights latitude and longitude together when only one conflicts', async () => {
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail() })
        .onGet(URL)
        .reply(200, { data: detail({ latitude: 41.5, updatedAt: MICROS_2 }) });
      apiMock.onPatch(URL).reply(409, staleReply());
      await openEdit();

      change('Latitude', '40.1');
      change('Longitude', '-73.1');
      save();

      expect(await screen.findByRole('status')).toHaveTextContent(
        /highlighted: Latitude, Longitude/,
      );
      expect(labelled('Latitude').closest('div[class*="conflict"]')).not.toBeNull();
      expect(labelled('Longitude').closest('div[class*="conflict"]')).not.toBeNull();
    });

    it('survives two STALEs in a row, rebasing onto each fresh token', async () => {
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail() })
        .onGet(URL)
        .replyOnce(200, { data: detail({ eventCount: 4, updatedAt: MICROS_2 }) })
        .onGet(URL)
        .reply(200, { data: detail({ eventCount: 5, updatedAt: MICROS_3 }) });
      apiMock
        .onPatch(URL)
        .replyOnce(409, staleReply(MICROS_2))
        .onPatch(URL)
        .replyOnce(409, staleReply(MICROS_3))
        .onPatch(URL)
        .reply(200, { data: detail() });
      await openEdit();

      change('Venue type', 'Indoor');
      save();
      await screen.findByRole('status');
      save();
      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled(),
      );
      await waitFor(() => expect(screen.getByText(/Events: 5/)).toBeInTheDocument());
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(3));
      expect(patchBody(1).expectedUpdatedAt).toBe(MICROS_2);
      expect(patchBody(2)).toEqual({ venueType: 'Indoor', expectedUpdatedAt: MICROS_3 });
      await screen.findByText('Venue list');
    });

    it('keeps the edits and says so when the reload did not return a newer copy', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(409, staleReply());
      await openEdit();

      change('Venue type', 'Indoor');
      save();

      await screen.findByText(/Couldn't load the latest version/);
      expect(labelled('Venue type').value).toBe('Indoor');
    });

    it('keeps the edits and the old token when the reload fails', async () => {
      apiMock.onGet(URL).replyOnce(200, { data: detail() }).onGet(URL).reply(500);
      apiMock.onPatch(URL).reply(409, staleReply());
      await openEdit();

      change('Venue type', 'Indoor');
      save();

      await screen.findByText(/Couldn't load the latest version/);
      expect(labelled('Venue type').value).toBe('Indoor');
    });

    it('refuses to rebase onto a different venue', async () => {
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail() })
        .onGet(URL)
        .reply(200, { data: detail({ id: SECOND_ID, name: 'Other', updatedAt: MICROS_2 }) });
      apiMock.onPatch(URL).reply(409, staleReply());
      await openEdit();

      change('Venue type', 'Indoor');
      save();

      await screen.findByText(/Couldn't load the latest version/);
      expect(labelled('Name').value).toBe('Brooklyn Mirage');
      expect(labelled('Venue type').value).toBe('Indoor');
    });

    it('asks for the one-way confirmation again after a rebase', async () => {
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail() })
        .onGet(URL)
        .reply(200, { data: detail({ eventCount: 9, updatedAt: MICROS_2 }) });
      apiMock.onPatch(URL).replyOnce(409, staleReply()).onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      change('Address', '');
      save();
      await confirmInDialog();
      await screen.findByRole('status');
      save();

      await confirmInDialog();
      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      expect(patchBody(1)).toEqual({ address: null, expectedUpdatedAt: MICROS_2 });
    });
  });

  describe('field source badges', () => {
    it('shows admin-owned only for fields in lockedFields, with no hand-back control', async () => {
      apiMock.onGet(URL).reply(200, {
        data: detail({
          primarySource: 'ADMIN',
          fieldProvenance: { name: 'ADMIN', address: 'TICKETMASTER' },
          lockedFields: ['name'],
        }),
      });
      await openEdit();

      expect(screen.getAllByText('Admin-owned')).toHaveLength(1);
      expect(screen.queryByText(/Hand back to sync/)).toBeNull();
      expect(screen.getAllByText('TICKETMASTER').length).toBeGreaterThan(0);
    });

    it('shows no admin-owned state for ADMIN provenance that is not in lockedFields', async () => {
      apiMock.onGet(URL).reply(200, {
        data: detail({ fieldProvenance: { address: 'ADMIN' }, lockedFields: [] }),
      });
      await openEdit();

      expect(screen.queryByText('Admin-owned')).toBeNull();
    });
  });

  describe('save errors', () => {
    it('offers the retry message for the deadlock 409', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(409, conflict(undefined, 'Another change; retry'));
      await openEdit();

      change('Venue type', 'Indoor');
      save();

      await screen.findByText(/Try saving again/);
    });

    it('shows the server message for a taken slug', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock
        .onPatch(URL)
        .reply(409, conflict({ field: 'slug', venueId: 'x' }, 'That slug is already in use'));
      await openEdit();

      change('Slug', 'taken');
      save();

      await screen.findByText('That slug is already in use');
    });

    it('lists duplicate venues on edit and resends with confirmDuplicate', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock
        .onPatch(URL)
        .replyOnce(
          409,
          conflict({
            reason: 'DUPLICATE_VENUE',
            matches: [{ id: 'x', name: 'The Mirage', city: 'Brooklyn', similarity: 0.91 }],
          }),
        )
        .onPatch(URL)
        .reply(200, { data: detail() });
      await openEdit();

      change('Name', 'Mirage');
      save();
      await screen.findByText('Another venue in this city has a very similar name:');
      expect(screen.getByText(/The Mirage/, { selector: 'li' })).toHaveTextContent('91%');
      fireEvent.click(screen.getByRole('button', { name: 'Save anyway' }));

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      expect(patchBody(1)).toEqual({
        name: 'Mirage',
        confirmDuplicate: true,
        expectedUpdatedAt: MICROS,
      });
    });

    it.each([
      ['Name', 'Mirage 2'],
      ['Slug', 'mirage-2'],
      ['City', 'Queens'],
    ])('drops the duplicate confirmation when %s changes', async (label, value) => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock
        .onPatch(URL)
        .reply(409, conflict({ reason: 'DUPLICATE_VENUE', matches: [{ id: 'x', name: 'M' }] }));
      await openEdit();

      change('Name', 'Mirage');
      save();
      await screen.findByRole('button', { name: 'Save anyway' });

      change(label, value);

      expect(screen.queryByRole('button', { name: 'Save anyway' })).toBeNull();
    });
  });

  describe('create', () => {
    it('omits blank fields, uppercases state, and sends numbers as numbers', async () => {
      apiMock.onPost('/admin/venues').reply(201, { data: detail() });
      renderAt('/admin/venues/new');

      change('Name', '  Mirage ');
      change('City', 'Brooklyn');
      change('State', 'ny');
      change('Latitude', '40.7');
      change('Longitude', '-73.9');
      change('Capacity', '6000');
      create();

      await waitFor(() => expect(apiMock.history.post).toHaveLength(1));
      expect(postBody()).toEqual({
        name: 'Mirage',
        city: 'Brooklyn',
        state: 'NY',
        latitude: 40.7,
        longitude: -73.9,
        capacity: 6000,
      });
      await screen.findByText('Venue list');
    });

    it('requires a name and a city', async () => {
      renderAt('/admin/venues/new');

      create();

      await screen.findByText('Name: is required');
      expect(screen.getByText('City: is required')).toBeInTheDocument();
      expect(apiMock.history.post).toHaveLength(0);
    });

    it('requires latitude and longitude together', async () => {
      renderAt('/admin/venues/new');

      change('Name', 'Mirage');
      change('City', 'Brooklyn');
      change('Latitude', '40.7');
      create();

      await screen.findByText(/enter both latitude and longitude, or neither/i);
      expect(apiMock.history.post).toHaveLength(0);
    });

    it('rejects a non-http image URL and a bad capacity', async () => {
      renderAt('/admin/venues/new');

      change('Name', 'Mirage');
      change('City', 'Brooklyn');
      change('Image URL', 'javascript:alert(1)');
      change('Capacity', '0');
      create();

      await screen.findByText(/Image URL: must start with http/);
      expect(screen.getByText(/Capacity: .*whole number/)).toBeInTheDocument();
      expect(apiMock.history.post).toHaveLength(0);
    });

    it('only previews an http(s) image', async () => {
      renderAt('/admin/venues/new');

      change('Image URL', 'javascript:alert(1)');
      expect(screen.queryByAltText('Venue preview')).toBeNull();
      change('Image URL', 'https://img.example/v.jpg');
      expect(screen.getByAltText('Venue preview')).toHaveAttribute(
        'src',
        'https://img.example/v.jpg',
      );
    });

    it('lists duplicate matches and resubmits with confirmDuplicate on "Create anyway"', async () => {
      apiMock
        .onPost('/admin/venues')
        .replyOnce(
          409,
          conflict({
            reason: 'DUPLICATE_VENUE',
            matches: [{ id: 'x', name: 'Mirage', city: 'Brooklyn', similarity: 0.9 }],
          }),
        )
        .onPost('/admin/venues')
        .reply(201, { data: detail() });
      renderAt('/admin/venues/new');

      change('Name', 'Mirage');
      change('City', 'Brooklyn');
      create();
      await screen.findByText('Another venue in this city has a very similar name:');
      fireEvent.click(screen.getByRole('button', { name: 'Create anyway' }));

      await waitFor(() => expect(apiMock.history.post).toHaveLength(2));
      expect(postBody(1)).toEqual({ name: 'Mirage', city: 'Brooklyn', confirmDuplicate: true });
      await screen.findByText('Venue list');
    });

    it('sends one POST when the form is submitted twice before React re-renders', async () => {
      apiMock.onPost('/admin/venues').reply(201, { data: detail() });
      renderAt('/admin/venues/new');

      change('Name', 'Mirage');
      change('City', 'Brooklyn');
      const form = screen.getByRole('button', { name: 'Create venue' }).closest('form') as Element;
      act(() => {
        fireEvent.submit(form);
        fireEvent.submit(form);
      });

      await screen.findByText('Venue list');
      expect(apiMock.history.post).toHaveLength(1);
    });

    it('sends one POST when "Create anyway" is clicked twice before React re-renders', async () => {
      apiMock
        .onPost('/admin/venues')
        .replyOnce(409, conflict({ reason: 'DUPLICATE_VENUE', matches: [{ id: 'x', name: 'M' }] }))
        .onPost('/admin/venues')
        .reply(201, { data: detail() });
      renderAt('/admin/venues/new');

      change('Name', 'Mirage');
      change('City', 'Brooklyn');
      create();
      const anyway = await screen.findByRole('button', { name: 'Create anyway' });
      act(() => {
        fireEvent.click(anyway);
        fireEvent.click(anyway);
      });

      await screen.findByText('Venue list');
      expect(apiMock.history.post).toHaveLength(2);
    });

    it('shows the retry message for the deadlock 409 on create', async () => {
      apiMock.onPost('/admin/venues').reply(409, conflict(undefined, 'In progress; retry'));
      renderAt('/admin/venues/new');

      change('Name', 'Mirage');
      change('City', 'Brooklyn');
      create();

      await screen.findByText(/Try saving again/);
    });
  });

  describe('cached copy', () => {
    it('seeds the form from the fetch after mount, not an older cached copy', async () => {
      apiMock.restore();
      apiMock = new MockAdapter(apiClient, { delayResponse: 50 });
      apiMock.onGet(URL).reply(200, { data: detail() });
      queryClient.setQueryData(
        ['admin-venue', VENUE_ID],
        detail({ address: 'OLD CACHED', updatedAt: '2026-01-01T00:00:00.000001Z' }),
      );

      renderAt(`/admin/venues/${VENUE_ID}/edit`);
      await screen.findByDisplayValue('Brooklyn Mirage');

      expect(labelled('Address').value).toBe('140 Stewart Ave');
    });
  });

  describe('route handling', () => {
    it('shows not-found for a 404', async () => {
      apiMock.onGet(URL).reply(404, { error: { code: 'NOT_FOUND', message: 'Venue not found' } });
      renderAt(`/admin/venues/${VENUE_ID}/edit`);

      await screen.findByText('Venue not found');
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it('offers a retry instead of not-found when the load fails for another reason', async () => {
      apiMock
        .onGet(URL)
        .replyOnce(500, { error: { code: 'INTERNAL', message: 'boom' } })
        .onGet(URL)
        .reply(200, { data: detail() });
      renderAt(`/admin/venues/${VENUE_ID}/edit`);

      await screen.findByText("Couldn't load this venue");
      expect(screen.queryByText('Venue not found')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await screen.findByDisplayValue('Brooklyn Mirage');
    });

    it('shows not-found for an id that is not a UUID, without calling the API', async () => {
      renderAt('/admin/venues/not-a-uuid/edit');

      await screen.findByText('Venue not found');
      expect(apiMock.history.get).toHaveLength(0);
    });

    it("remounts when the URL id changes, dropping the first venue's edits", async () => {
      const second = detail({ id: SECOND_ID, name: 'Other', slug: 'other' });
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onGet(`/admin/venues/${SECOND_ID}`).reply(200, { data: second });

      function Jump() {
        const navigate = useNavigate();
        return (
          <button type="button" onClick={() => navigate(`/admin/venues/${SECOND_ID}/edit`)}>
            Jump
          </button>
        );
      }
      render(
        <MemoryRouter initialEntries={[`/admin/venues/${VENUE_ID}/edit`]}>
          <QueryClientProvider client={queryClient}>
            <Routes>
              <Route
                path="/admin/venues/:id/edit"
                element={
                  <>
                    <Jump />
                    <AdminVenueForm />
                  </>
                }
              />
            </Routes>
          </QueryClientProvider>
        </MemoryRouter>,
      );
      await screen.findByDisplayValue('Brooklyn Mirage');
      change('Address', 'Unsaved typing');

      fireEvent.click(screen.getByRole('button', { name: 'Jump' }));

      await screen.findByDisplayValue('Other');
      expect(screen.queryByDisplayValue('Unsaved typing')).toBeNull();
      expect(screen.queryByText(/Renaming this venue/)).toBeNull();
    });
  });
});
