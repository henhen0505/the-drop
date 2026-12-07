import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../../services/api';
import AdminArtistForm from './AdminArtistForm';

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
      <button type="button" onClick={() => onChange([...selectedIds, 'g3'])}>
        Add genre
      </button>
    </div>
  ),
}));

const ARTIST_ID = '11111111-1111-4111-8111-111111111111';
const URL = `/admin/artists/${ARTIST_ID}`;
const MICROS = '2026-11-12T10:00:00.123456Z';
const MICROS_2 = '2026-11-12T10:05:00.654321Z';
const SPOTIFY_ID = '4Z8W4fKeB5YxbusRsdQVPb';

function detail(overrides: Record<string, unknown> = {}) {
  return {
    id: ARTIST_ID,
    name: 'Rezz',
    slug: 'rezz',
    imageUrl: null,
    bio: 'Canadian producer.',
    spotifyId: SPOTIFY_ID,
    lastfmId: null,
    musicbrainzId: null,
    spotifyUrl: null,
    soundcloudUrl: null,
    appleMusicUrl: null,
    genres: [
      { id: 'g1', name: 'Techno', slug: 'techno' },
      { id: 'g2', name: 'House', slug: 'house' },
    ],
    primarySource: 'SPOTIFY',
    confidence: 'TRUSTED_SOURCE',
    fieldProvenance: { bio: 'LASTFM', name: 'SPOTIFY' },
    lockedFields: [],
    followerCount: 3,
    eventCount: 1,
    upcomingEventCount: 1,
    lastVerifiedAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: MICROS,
    ...overrides,
  };
}

function conflict(details?: unknown, message = 'conflict') {
  return { error: { code: 'CONFLICT', message, details } };
}

describe('AdminArtistForm', () => {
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
            <Route path="/admin/artists/new" element={<AdminArtistForm />} />
            <Route path="/admin/artists/:id/edit" element={<AdminArtistForm />} />
            <Route path="/admin/artists" element={<p>Artist list</p>} />
          </Routes>
        </QueryClientProvider>
      </MemoryRouter>,
    );
  }

  async function openEdit() {
    renderAt(`/admin/artists/${ARTIST_ID}/edit`);
    await screen.findByDisplayValue('Rezz');
  }

  const labelled = (text: string) => screen.getByLabelText(text) as HTMLInputElement;
  const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
  const refreshButton = () => screen.getByRole('button', { name: 'Refresh from Spotify' });
  const patchBody = (index = 0) =>
    JSON.parse(apiMock.history.patch[index]?.data as string) as Record<string, unknown>;
  const postBody = (index = 0) =>
    JSON.parse(apiMock.history.post[index]?.data as string) as Record<string, unknown>;

  describe('edit', () => {
    it('sends only the dirty fields plus expectedUpdatedAt, never an unchanged slug', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Bio'), { target: { value: 'Updated bio.' } });
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ bio: 'Updated bio.', expectedUpdatedAt: MICROS });
      await screen.findByText('Artist list');
    });

    it('sends expectedUpdatedAt byte-for-byte, with its microseconds', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Name'), { target: { value: 'REZZ' } });
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(apiMock.history.patch[0]?.data).toContain(`"expectedUpdatedAt":"${MICROS}"`);
    });

    it('sends null for a blanked field and nothing for untouched empty ones', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Bio'), { target: { value: '   ' } });
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(Object.keys(patchBody()).sort()).toEqual(['bio', 'expectedUpdatedAt']);
      expect(patchBody()).toHaveProperty('bio', null);
    });

    it('sends a slug or spotifyId only when the admin changed it', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Slug'), { target: { value: 'rezz-ca' } });
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ slug: 'rezz-ca', expectedUpdatedAt: MICROS });
    });

    it('treats a genre reorder as no change and a pick as a change', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      fireEvent.click(screen.getByRole('button', { name: 'Reverse genres' }));
      save();
      await screen.findByText('No changes to save.');
      expect(apiMock.history.patch).toHaveLength(0);

      fireEvent.click(screen.getByRole('button', { name: 'Add genre' }));
      save();
      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody().genreIds).toEqual(['g2', 'g1', 'g3']);
    });

    it('on STALE: reloads, keeps the edit over fresh values, and the second save succeeds', async () => {
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail() })
        .onGet(URL)
        .reply(200, {
          data: detail({ bio: 'Synced bio.', followerCount: 4, updatedAt: MICROS_2 }),
        });
      apiMock
        .onPatch(URL)
        .replyOnce(409, conflict({ reason: 'STALE', updatedAt: MICROS_2 }, 'This artist changed'))
        .onPatch(URL)
        .reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Name'), { target: { value: 'REZZ' } });
      save();

      const notice = await screen.findByRole('status');
      expect(notice).toHaveTextContent(/changed since you opened it/i);
      expect(screen.queryByText('This artist changed')).toBeNull();
      expect(labelled('Name').value).toBe('REZZ');
      expect(labelled('Bio').value).toBe('Synced bio.');
      expect(apiMock.history.patch).toHaveLength(1);
      expect(screen.queryByText('Artist list')).toBeNull();

      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      expect(patchBody(1)).toEqual({ name: 'REZZ', expectedUpdatedAt: MICROS_2 });
      await screen.findByText('Artist list');
    });

    it('on STALE: highlights an edited field the server also changed', async () => {
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail() })
        .onGet(URL)
        .reply(200, { data: detail({ bio: 'Server bio.', updatedAt: MICROS_2 }) });
      apiMock.onPatch(URL).reply(409, conflict({ reason: 'STALE', updatedAt: MICROS_2 }));
      await openEdit();

      fireEvent.change(labelled('Bio'), { target: { value: 'My bio.' } });
      save();

      expect(await screen.findByRole('status')).toHaveTextContent(/highlighted: Bio/);
      expect(labelled('Bio').value).toBe('My bio.');
    });

    it('keeps the edits and says so when the reload after STALE did not return a newer copy', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(409, conflict({ reason: 'STALE', updatedAt: MICROS_2 }));
      await openEdit();

      fireEvent.change(labelled('Name'), { target: { value: 'REZZ' } });
      save();

      await screen.findByText(/Couldn't load the latest version/);
      expect(labelled('Name').value).toBe('REZZ');
    });

    it('offers the retry message for the deadlock 409', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(409, conflict(undefined, 'Another change; retry'));
      await openEdit();

      fireEvent.change(labelled('Name'), { target: { value: 'REZZ' } });
      save();

      await screen.findByText(/Try saving again/);
    });

    it('runs the duplicate-name flow on edit with confirmDuplicateName', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock
        .onPatch(URL)
        .replyOnce(
          409,
          conflict({
            reason: 'DUPLICATE_NAME',
            matches: [{ id: 'x', name: 'Rezz', slug: 'rezz-2', spotifyId: null }],
          }),
        )
        .onPatch(URL)
        .reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Name'), { target: { value: 'Rezz ' } });
      fireEvent.change(labelled('Name'), { target: { value: 'REZZ' } });
      save();
      await screen.findByText('Another artist already has this name:');
      fireEvent.click(screen.getByRole('button', { name: 'Save anyway' }));

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      expect(patchBody(1)).toEqual({
        name: 'REZZ',
        confirmDuplicateName: true,
        expectedUpdatedAt: MICROS,
      });
    });
  });

  describe('field source badges', () => {
    it('shows only Name as admin-owned for primarySource ADMIN with lockedFields [name]', async () => {
      apiMock.onGet(URL).reply(200, {
        data: detail({
          primarySource: 'ADMIN',
          confidence: 'ADMIN_VERIFIED',
          fieldProvenance: { name: 'ADMIN' },
          lockedFields: ['name'],
        }),
      });
      await openEdit();

      expect(screen.getAllByText('Admin-owned')).toHaveLength(1);
      expect(screen.getByLabelText('Hand back to sync: Name')).toBeInTheDocument();
      expect(screen.queryByLabelText('Hand back to sync: Bio')).toBeNull();
    });

    it('shows no admin-owned state for a field whose provenance says ADMIN but is not in lockedFields', async () => {
      apiMock.onGet(URL).reply(200, {
        data: detail({ fieldProvenance: { bio: 'ADMIN' }, lockedFields: [] }),
      });
      await openEdit();

      expect(screen.queryByText('Admin-owned')).toBeNull();
    });

    it('shows the source of a field a source owns', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      await openEdit();

      expect(screen.getByText('LASTFM')).toBeInTheDocument();
    });

    it('sends unlockFields for a ticked "Hand back to sync", with no other field', async () => {
      apiMock.onGet(URL).reply(200, {
        data: detail({ fieldProvenance: { bio: 'ADMIN' }, lockedFields: ['bio'] }),
      });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      fireEvent.click(screen.getByLabelText('Hand back to sync: Bio'));
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ unlockFields: ['bio'], expectedUpdatedAt: MICROS });
    });

    it('drops the unlock for a field the admin also edits, since the API rejects both', async () => {
      apiMock.onGet(URL).reply(200, {
        data: detail({ fieldProvenance: { bio: 'ADMIN' }, lockedFields: ['bio'] }),
      });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      fireEvent.click(screen.getByLabelText('Hand back to sync: Bio'));
      fireEvent.change(labelled('Bio'), { target: { value: 'New bio.' } });
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ bio: 'New bio.', expectedUpdatedAt: MICROS });
    });
  });

  describe('Refresh from Spotify', () => {
    it('is disabled while there are unsaved edits and enabled again when they are undone', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      await openEdit();

      expect(refreshButton()).toBeEnabled();
      fireEvent.change(labelled('Bio'), { target: { value: 'Typing...' } });
      expect(refreshButton()).toBeDisabled();
      fireEvent.change(labelled('Bio'), { target: { value: 'Canadian producer.' } });
      expect(refreshButton()).toBeEnabled();
    });

    it('is disabled while a hand-back is ticked', async () => {
      apiMock.onGet(URL).reply(200, {
        data: detail({ fieldProvenance: { bio: 'ADMIN' }, lockedFields: ['bio'] }),
      });
      await openEdit();

      fireEvent.click(screen.getByLabelText('Hand back to sync: Bio'));
      expect(refreshButton()).toBeDisabled();
    });

    it('is absent when the artist has no Spotify id', async () => {
      apiMock.onGet(URL).reply(200, { data: detail({ spotifyId: null }) });
      await openEdit();

      expect(screen.queryByRole('button', { name: 'Refresh from Spotify' })).toBeNull();
    });

    it('refreshes, shows skippedLocked, refetches, and resets the baseline and expectedUpdatedAt', async () => {
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail() })
        .onGet(URL)
        .reply(200, {
          data: detail({
            bio: 'Refreshed bio.',
            imageUrl: 'https://img.example/rezz.jpg',
            updatedAt: MICROS_2,
          }),
        });
      apiMock
        .onPost(`/artists/ingest/spotify/${SPOTIFY_ID}`)
        .reply(200, { data: { artistId: ARTIST_ID, isNew: false, skippedLocked: ['name'] } });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      fireEvent.click(refreshButton());

      await screen.findByText(/Left alone because they are admin-owned: Name/);
      expect(labelled('Bio').value).toBe('Refreshed bio.');
      expect(labelled('Image URL').value).toBe('https://img.example/rezz.jpg');
      expect(apiMock.history.get).toHaveLength(2);
      // The refreshed values are the new baseline: saving one edit does not write them back.
      fireEvent.change(labelled('Name'), { target: { value: 'REZZ' } });
      save();
      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ name: 'REZZ', expectedUpdatedAt: MICROS_2 });
    });

    it('explains a musicbrainzId 409', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock
        .onPost(`/artists/ingest/spotify/${SPOTIFY_ID}`)
        .reply(409, conflict({ field: 'musicbrainzId' }, 'That MusicBrainz ID is already in use'));
      await openEdit();

      fireEvent.click(refreshButton());

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/MusicBrainz match is already linked to another artist/);
      expect(refreshButton()).toBeEnabled();
    });

    it('asks to try again on the retryable 409', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock
        .onPost(`/artists/ingest/spotify/${SPOTIFY_ID}`)
        .reply(409, conflict(undefined, 'Another change to the catalog is in progress; retry'));
      await openEdit();

      fireEvent.click(refreshButton());

      expect(await screen.findByRole('alert')).toHaveTextContent(/try the refresh again/i);
      expect(refreshButton()).toBeEnabled();
    });
  });

  describe('create', () => {
    it('omits blank fields, tells the admin blanks are filled from Spotify, and sends no slug', async () => {
      apiMock.onPost('/admin/artists').reply(201, { data: detail() });
      renderAt('/admin/artists/new');

      expect(
        screen.getByText(/Fields you leave blank are filled from Spotify on the next refresh/),
      ).toBeInTheDocument();
      fireEvent.change(labelled('Name'), { target: { value: '  Rezz ' } });
      fireEvent.change(labelled('Bio'), { target: { value: '   ' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create artist' }));

      await waitFor(() => expect(apiMock.history.post).toHaveLength(1));
      expect(postBody()).toEqual({ name: 'Rezz' });
      await screen.findByText('Artist list');
    });

    it('sends the fields that were filled in, trimmed', async () => {
      apiMock.onPost('/admin/artists').reply(201, { data: detail() });
      renderAt('/admin/artists/new');

      fireEvent.change(labelled('Name'), { target: { value: 'Rezz' } });
      fireEvent.change(labelled('Spotify ID'), { target: { value: ` ${SPOTIFY_ID} ` } });
      fireEvent.click(screen.getByRole('button', { name: 'Add genre' }));
      fireEvent.click(screen.getByRole('button', { name: 'Create artist' }));

      await waitFor(() => expect(apiMock.history.post).toHaveLength(1));
      expect(postBody()).toEqual({ name: 'Rezz', spotifyId: SPOTIFY_ID, genreIds: ['g3'] });
    });

    it('requires a name', async () => {
      renderAt('/admin/artists/new');

      fireEvent.click(screen.getByRole('button', { name: 'Create artist' }));

      await screen.findByText('Name is required.');
      expect(apiMock.history.post).toHaveLength(0);
    });

    it('lists duplicate matches and resubmits with confirmDuplicateName on "Create anyway"', async () => {
      apiMock
        .onPost('/admin/artists')
        .replyOnce(
          409,
          conflict({
            reason: 'DUPLICATE_NAME',
            matches: [{ id: 'x', name: 'Rezz', slug: 'rezz', spotifyId: SPOTIFY_ID }],
          }),
        )
        .onPost('/admin/artists')
        .reply(201, { data: detail() });
      renderAt('/admin/artists/new');

      fireEvent.change(labelled('Name'), { target: { value: 'Rezz' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create artist' }));

      await screen.findByText('Another artist already has this name:');
      expect(screen.getByText(/rezz/, { selector: 'li' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Create anyway' }));

      await waitFor(() => expect(apiMock.history.post).toHaveLength(2));
      expect(postBody(1)).toEqual({ name: 'Rezz', confirmDuplicateName: true });
      await screen.findByText('Artist list');
    });

    it('drops the duplicate warning when the name changes', async () => {
      apiMock
        .onPost('/admin/artists')
        .reply(409, conflict({ reason: 'DUPLICATE_NAME', matches: [{ id: 'x', name: 'Rezz' }] }));
      renderAt('/admin/artists/new');

      fireEvent.change(labelled('Name'), { target: { value: 'Rezz' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create artist' }));
      await screen.findByText('Another artist already has this name:');

      fireEvent.change(labelled('Name'), { target: { value: 'Rezz II' } });

      expect(screen.queryByText('Another artist already has this name:')).toBeNull();
    });

    it('shows the server message for a taken slug', async () => {
      apiMock
        .onPost('/admin/artists')
        .reply(409, conflict({ field: 'slug', artistId: 'x' }, 'That slug is already in use'));
      renderAt('/admin/artists/new');

      fireEvent.change(labelled('Name'), { target: { value: 'Rezz' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create artist' }));

      await screen.findByText('That slug is already in use');
    });
  });

  describe('edge cases', () => {
    const SECOND_ID = '22222222-2222-4222-8222-222222222222';
    const staleReply = (updatedAt = MICROS_2) => conflict({ reason: 'STALE', updatedAt });

    it('shows not-found for a 404', async () => {
      apiMock.onGet(URL).reply(404, { error: { code: 'NOT_FOUND', message: 'Artist not found' } });
      renderAt(`/admin/artists/${ARTIST_ID}/edit`);

      await screen.findByText('Artist not found');
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    });

    it('offers a retry instead of not-found when the load fails for another reason', async () => {
      apiMock
        .onGet(URL)
        .replyOnce(500, { error: { code: 'INTERNAL', message: 'boom' } })
        .onGet(URL)
        .reply(200, { data: detail() });
      renderAt(`/admin/artists/${ARTIST_ID}/edit`);

      await screen.findByText("Couldn't load this artist");
      expect(screen.queryByText('Artist not found')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await screen.findByDisplayValue('Rezz');
    });

    it('shows not-found for an id that is not a UUID, without calling the API', async () => {
      renderAt('/admin/artists/not-a-uuid/edit');

      await screen.findByText('Artist not found');
      expect(apiMock.history.get).toHaveLength(0);
    });

    it('survives two STALEs in a row, rebasing onto each fresh token', async () => {
      const MICROS_3 = '2026-11-12T10:09:00.999999Z';
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail() })
        .onGet(URL)
        .replyOnce(200, { data: detail({ followerCount: 4, updatedAt: MICROS_2 }) })
        .onGet(URL)
        .reply(200, { data: detail({ followerCount: 5, updatedAt: MICROS_3 }) });
      apiMock
        .onPatch(URL)
        .replyOnce(409, staleReply(MICROS_2))
        .onPatch(URL)
        .replyOnce(409, staleReply(MICROS_3))
        .onPatch(URL)
        .reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Name'), { target: { value: 'REZZ' } });
      save();
      await screen.findByRole('status');
      save();
      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      await waitFor(() =>
        expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled(),
      );
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(3));
      expect(patchBody(1).expectedUpdatedAt).toBe(MICROS_2);
      expect(patchBody(2)).toEqual({ name: 'REZZ', expectedUpdatedAt: MICROS_3 });
      await screen.findByText('Artist list');
    });

    it('keeps the edits and the old token when the reload after STALE fails', async () => {
      apiMock.onGet(URL).replyOnce(200, { data: detail() }).onGet(URL).reply(500);
      apiMock.onPatch(URL).reply(409, staleReply());
      await openEdit();

      fireEvent.change(labelled('Name'), { target: { value: 'REZZ' } });
      save();

      await screen.findByText(/Couldn't load the latest version/);
      expect(labelled('Name').value).toBe('REZZ');
    });

    it('refuses to rebase onto a different artist', async () => {
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail() })
        .onGet(URL)
        .reply(200, { data: detail({ id: SECOND_ID, name: 'Other', updatedAt: MICROS_2 }) });
      apiMock.onPatch(URL).reply(409, staleReply());
      await openEdit();

      fireEvent.change(labelled('Name'), { target: { value: 'REZZ' } });
      save();

      await screen.findByText(/Couldn't load the latest version/);
      expect(labelled('Name').value).toBe('REZZ');
    });

    it('unticks a hand-back whose field another admin changed, and says so', async () => {
      const locked = { fieldProvenance: { bio: 'ADMIN' }, lockedFields: ['bio'] };
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail(locked) })
        .onGet(URL)
        .reply(200, {
          data: detail({ ...locked, bio: 'Their new bio.', updatedAt: MICROS_2 }),
        });
      apiMock.onPatch(URL).replyOnce(409, staleReply()).onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      fireEvent.click(screen.getByLabelText('Hand back to sync: Bio'));
      fireEvent.change(labelled('Name'), { target: { value: 'REZZ' } });
      save();

      const notice = await screen.findByRole('status');
      expect(notice).toHaveTextContent(/"Hand back to sync" was cleared for Bio/);
      expect(screen.getByLabelText('Hand back to sync: Bio')).not.toBeChecked();
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      expect(patchBody(1)).toEqual({ name: 'REZZ', expectedUpdatedAt: MICROS_2 });
    });

    it('keeps a hand-back whose field did not change on the server', async () => {
      const locked = { fieldProvenance: { bio: 'ADMIN' }, lockedFields: ['bio'] };
      apiMock
        .onGet(URL)
        .replyOnce(200, { data: detail(locked) })
        .onGet(URL)
        .reply(200, { data: detail({ ...locked, followerCount: 9, updatedAt: MICROS_2 }) });
      apiMock.onPatch(URL).replyOnce(409, staleReply()).onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      fireEvent.click(screen.getByLabelText('Hand back to sync: Bio'));
      save();
      await screen.findByRole('status');

      expect(screen.getByLabelText('Hand back to sync: Bio')).toBeChecked();
      save();
      await waitFor(() => expect(apiMock.history.patch).toHaveLength(2));
      expect(patchBody(1)).toEqual({ unlockFields: ['bio'], expectedUpdatedAt: MICROS_2 });
    });

    it('does not call a refresh that created a new artist a success', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock
        .onPost(`/artists/ingest/spotify/${SPOTIFY_ID}`)
        .reply(201, { data: { artistId: SECOND_ID, isNew: true } });
      await openEdit();

      fireEvent.click(refreshButton());

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/no longer belongs to this artist/);
      expect(alert).toHaveTextContent(/created a new artist/);
      expect(screen.getByRole('link', { name: 'Open that artist' })).toHaveAttribute(
        'href',
        `/admin/artists/${SECOND_ID}/edit`,
      );
      expect(screen.queryByText(/^Refreshed from Spotify/)).toBeNull();
      expect(apiMock.history.get).toHaveLength(1);
    });

    it('does not call a refresh that updated a different artist a success', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock
        .onPost(`/artists/ingest/spotify/${SPOTIFY_ID}`)
        .reply(200, { data: { artistId: SECOND_ID, isNew: false } });
      await openEdit();

      fireEvent.click(refreshButton());

      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(/updated a different artist/);
      expect(apiMock.history.get).toHaveLength(1);
    });

    it("remounts when the URL id changes, dropping the first artist's edits", async () => {
      const second = detail({ id: SECOND_ID, name: 'Other', slug: 'other' });
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onGet(`/admin/artists/${SECOND_ID}`).reply(200, { data: second });

      function Jump() {
        const navigate = useNavigate();
        return (
          <button type="button" onClick={() => navigate(`/admin/artists/${SECOND_ID}/edit`)}>
            Jump
          </button>
        );
      }
      render(
        <MemoryRouter initialEntries={[`/admin/artists/${ARTIST_ID}/edit`]}>
          <QueryClientProvider client={queryClient}>
            <Routes>
              <Route
                path="/admin/artists/:id/edit"
                element={
                  <>
                    <Jump />
                    <AdminArtistForm />
                  </>
                }
              />
            </Routes>
          </QueryClientProvider>
        </MemoryRouter>,
      );
      await screen.findByDisplayValue('Rezz');
      fireEvent.change(labelled('Bio'), { target: { value: 'Unsaved typing' } });

      fireEvent.click(screen.getByRole('button', { name: 'Jump' }));

      await screen.findByDisplayValue('Other');
      expect(screen.queryByDisplayValue('Unsaved typing')).toBeNull();
      expect(refreshButton()).toBeEnabled();
    });

    it('drops the duplicate confirmation when the slug changes', async () => {
      apiMock
        .onPost('/admin/artists')
        .reply(409, conflict({ reason: 'DUPLICATE_NAME', matches: [{ id: 'x', name: 'Rezz' }] }));
      renderAt('/admin/artists/new');

      fireEvent.change(labelled('Name'), { target: { value: 'Rezz' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create artist' }));
      await screen.findByRole('button', { name: 'Create anyway' });

      fireEvent.change(labelled('Slug'), { target: { value: 'rezz-ca' } });

      expect(screen.queryByRole('button', { name: 'Create anyway' })).toBeNull();
    });

    it('treats a blanked slug in edit mode as "keep the current slug"', async () => {
      apiMock.onGet(URL).reply(200, { data: detail() });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('Slug'), { target: { value: '  ' } });
      fireEvent.change(labelled('Name'), { target: { value: 'REZZ' } });
      save();

      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ name: 'REZZ', expectedUpdatedAt: MICROS });
    });

    it('does not count a case-only MusicBrainz id edit as a change', async () => {
      const mbid = 'b1a9c0e9-d987-4042-ae91-78d6a3267d69';
      apiMock.onGet(URL).reply(200, { data: detail({ musicbrainzId: mbid }) });
      apiMock.onPatch(URL).reply(200, { data: detail() });
      await openEdit();

      fireEvent.change(labelled('MusicBrainz ID'), { target: { value: mbid.toUpperCase() } });
      save();
      await screen.findByText('No changes to save.');
      expect(refreshButton()).toBeEnabled();

      fireEvent.change(labelled('Name'), { target: { value: 'REZZ' } });
      save();
      await waitFor(() => expect(apiMock.history.patch).toHaveLength(1));
      expect(patchBody()).toEqual({ name: 'REZZ', expectedUpdatedAt: MICROS });
    });
  });
});
