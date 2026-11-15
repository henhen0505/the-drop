import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import {
  ApiRequestError,
  apiClient,
  isRetryableConflict,
  isStaleConflict,
} from '../../services/api';
import {
  duplicateMatches,
  uniqueConflictField,
  useAdminArtist,
  useAdminArtists,
  useCreateArtist,
  useDeleteArtist,
  useRefreshArtistFromSpotify,
  useUpdateArtist,
} from './useAdminArtists';

const MICROS = '2026-11-12T10:00:00.123456Z';
const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SPOTIFY_ID = '4Z8W4fKeB5YxbusRsdQVPb';

function conflict(details?: unknown, message = 'conflict') {
  return new ApiRequestError({ error: { code: 'CONFLICT', message, details } }, 409);
}

describe('useAdminArtists hooks', () => {
  let apiMock: MockAdapter;
  let queryClient: QueryClient;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  });

  afterEach(() => {
    apiMock.restore();
  });

  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }

  describe('useAdminArtists', () => {
    it('sends trimmed, lowercased q with the filters as query params', async () => {
      apiMock.onGet('/admin/artists').reply(200, { data: [], cursor: null });

      const { result } = renderHook(
        () => useAdminArtists({ q: '  ReZZ ', confidence: 'UNVERIFIED', hasSpotify: false }),
        { wrapper },
      );
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      expect(apiMock.history.get[0]?.params).toEqual({
        q: 'rezz',
        confidence: 'UNVERIFIED',
        hasSpotify: false,
        cursor: undefined,
      });
    });

    it('omits a blank q and shares one cache entry for equivalent filters', async () => {
      apiMock.onGet('/admin/artists').reply(200, { data: [], cursor: null });

      const first = renderHook(() => useAdminArtists({ q: '  ' }), { wrapper });
      await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
      const second = renderHook(() => useAdminArtists({ q: '' }), { wrapper });
      await waitFor(() => expect(second.result.current.isSuccess).toBe(true));

      expect(apiMock.history.get[0]?.params.q).toBeUndefined();
      expect(queryClient.getQueryCache().getAll()).toHaveLength(1);
    });

    it('treats case and whitespace variants of q as one query key', async () => {
      apiMock.onGet('/admin/artists').reply(200, { data: [], cursor: null });

      const first = renderHook(() => useAdminArtists({ q: 'Rezz' }), { wrapper });
      await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
      const second = renderHook(() => useAdminArtists({ q: ' rezz ' }), { wrapper });
      await waitFor(() => expect(second.result.current.isSuccess).toBe(true));

      expect(queryClient.getQueryCache().getAll()).toHaveLength(1);
    });
  });

  describe('useAdminArtist', () => {
    it('keys the detail query on the lowercased id', async () => {
      apiMock.onGet('/admin/artists/' + ID).reply(200, { data: { id: ID } });

      const { result } = renderHook(() => useAdminArtist(ID.toUpperCase()), { wrapper });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      expect(queryClient.getQueryData(['admin-artist', ID])).toEqual({ id: ID });
    });
  });

  describe('useAdminArtist id validation', () => {
    it('does not call the API for an id that is not a UUID', () => {
      const { result } = renderHook(() => useAdminArtist('../admin/users'), { wrapper });

      expect(result.current.fetchStatus).toBe('idle');
      expect(apiMock.history.get).toHaveLength(0);
    });
  });

  describe('useUpdateArtist', () => {
    it('sends expectedUpdatedAt byte-for-byte, microseconds intact, and only the fields given', async () => {
      apiMock.onPatch('/admin/artists/a1').reply(200, { data: { id: 'a1' } });
      queryClient.setQueryData(['admin-artist', 'a1'], { id: 'a1' });
      queryClient.setQueryData(['admin-artists', {}], { pages: [] });

      const { result } = renderHook(() => useUpdateArtist('a1'), { wrapper });
      act(() => {
        result.current.mutate({ expectedUpdatedAt: MICROS, bio: null });
      });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      const raw = apiMock.history.patch[0]?.data as string;
      expect(raw).toBe(`{"expectedUpdatedAt":"${MICROS}","bio":null}`);
      expect(queryClient.getQueryState(['admin-artist', 'a1'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['admin-artists', {}])?.isInvalidated).toBe(true);
    });
  });

  describe('useCreateArtist', () => {
    it('POSTs the body as given and invalidates the list', async () => {
      apiMock.onPost('/admin/artists').reply(201, { data: { id: 'a1' } });
      queryClient.setQueryData(['admin-artists', {}], { pages: [] });

      const { result } = renderHook(() => useCreateArtist(), { wrapper });
      act(() => {
        result.current.mutate({ name: 'Rezz' });
      });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(JSON.parse(apiMock.history.post[0]?.data as string)).toEqual({ name: 'Rezz' });
      expect(queryClient.getQueryState(['admin-artists', {}])?.isInvalidated).toBe(true);
    });
  });

  describe('useDeleteArtist', () => {
    it('DELETEs (204) and invalidates the list', async () => {
      apiMock.onDelete('/admin/artists/a1').reply(204);
      queryClient.setQueryData(['admin-artists', {}], { pages: [] });

      const { result } = renderHook(() => useDeleteArtist(), { wrapper });
      act(() => {
        result.current.mutate('a1');
      });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(queryClient.getQueryState(['admin-artists', {}])?.isInvalidated).toBe(true);
    });
  });

  describe('useRefreshArtistFromSpotify', () => {
    it('POSTs the ingest endpoint and resolves with skippedLocked', async () => {
      apiMock
        .onPost(`/artists/ingest/spotify/${SPOTIFY_ID}`)
        .reply(200, { data: { artistId: 'a1', isNew: false, skippedLocked: ['name'] } });

      const { result } = renderHook(() => useRefreshArtistFromSpotify(), { wrapper });
      act(() => {
        result.current.mutate(SPOTIFY_ID);
      });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.data?.skippedLocked).toEqual(['name']);
    });
  });

  describe('conflict helpers', () => {
    it('recognises STALE, duplicate matches, unique-field and retryable conflicts', () => {
      expect(isStaleConflict(conflict({ reason: 'STALE', updatedAt: MICROS }))).toBe(true);
      expect(isStaleConflict(conflict({ reason: 'DUPLICATE_NAME', matches: [] }))).toBe(false);
      expect(isStaleConflict(new Error('x'))).toBe(false);

      const matches = [{ id: 'a2', name: 'Rezz', slug: 'rezz', spotifyId: null }];
      expect(duplicateMatches(conflict({ reason: 'DUPLICATE_NAME', matches }))).toEqual(matches);
      expect(duplicateMatches(conflict({ reason: 'STALE' }))).toBeNull();

      expect(uniqueConflictField(conflict({ field: 'musicbrainzId' }))).toBe('musicbrainzId');
      expect(uniqueConflictField(conflict({ field: 'bogus' }))).toBeNull();
      expect(uniqueConflictField(conflict())).toBeNull();

      // The deadlock 409 carries no details at all.
      expect(isRetryableConflict(conflict(undefined, 'In progress; retry'))).toBe(true);
      expect(isRetryableConflict(conflict(undefined, 'Already following'))).toBe(false);
      expect(isRetryableConflict(conflict({ field: 'slug' }))).toBe(false);
      expect(isRetryableConflict(conflict({ reason: 'STALE', updatedAt: MICROS }))).toBe(false);
    });
  });
});
