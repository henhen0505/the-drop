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
  venueReferencedCounts,
  useAdminVenue,
  useAdminVenues,
  useCreateVenue,
  useDeleteVenue,
  useUpdateVenue,
} from './useAdminVenues';

const MICROS = '2026-11-12T10:00:00.123456Z';
const ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function conflict(details?: unknown, message = 'conflict') {
  return new ApiRequestError({ error: { code: 'CONFLICT', message, details } }, 409);
}

describe('useAdminVenues hooks', () => {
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

  describe('useAdminVenues', () => {
    it('sends trimmed, lowercased q and city, and the missing filter', async () => {
      apiMock.onGet('/admin/venues').reply(200, { data: [], cursor: null });

      const { result } = renderHook(
        () => useAdminVenues({ q: '  Mirage ', city: ' Brooklyn ', missing: 'coordinates' }),
        { wrapper },
      );
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      expect(apiMock.history.get[0]?.params).toEqual({
        q: 'mirage',
        city: 'brooklyn',
        missing: 'coordinates',
        cursor: undefined,
      });
    });

    it('shares one cache entry for equivalent filters and drops blanks', async () => {
      apiMock.onGet('/admin/venues').reply(200, { data: [], cursor: null });

      const first = renderHook(() => useAdminVenues({ q: 'Mirage', city: '  ' }), { wrapper });
      await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
      const second = renderHook(() => useAdminVenues({ q: ' mirage ', city: '' }), { wrapper });
      await waitFor(() => expect(second.result.current.isSuccess).toBe(true));

      expect(apiMock.history.get[0]?.params.city).toBeUndefined();
      expect(queryClient.getQueryCache().getAll()).toHaveLength(1);
    });
  });

  describe('useAdminVenue', () => {
    it('keys the detail query on the lowercased id', async () => {
      apiMock.onGet('/admin/venues/' + ID).reply(200, { data: { id: ID } });

      const { result } = renderHook(() => useAdminVenue(ID.toUpperCase()), { wrapper });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      expect(queryClient.getQueryData(['admin-venue', ID])).toEqual({ id: ID });
    });

    it('does not call the API for an id that is not a UUID', () => {
      const { result } = renderHook(() => useAdminVenue('../admin/users'), { wrapper });

      expect(result.current.fetchStatus).toBe('idle');
      expect(apiMock.history.get).toHaveLength(0);
    });
  });

  describe('useUpdateVenue', () => {
    it('sends expectedUpdatedAt byte-for-byte, microseconds intact, and only the fields given', async () => {
      apiMock.onPatch('/admin/venues/v1').reply(200, { data: { id: 'v1' } });
      queryClient.setQueryData(['admin-venue', 'v1'], { id: 'v1' });
      queryClient.setQueryData(['admin-venues', {}], { pages: [] });

      const { result } = renderHook(() => useUpdateVenue('v1'), { wrapper });
      act(() => {
        result.current.mutate({ expectedUpdatedAt: MICROS, timezone: null });
      });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(apiMock.history.patch[0]?.data).toBe(
        `{"expectedUpdatedAt":"${MICROS}","timezone":null}`,
      );
      expect(queryClient.getQueryState(['admin-venue', 'v1'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['admin-venues', {}])?.isInvalidated).toBe(true);
    });
  });

  describe('useCreateVenue', () => {
    it('POSTs the body as given and invalidates the list', async () => {
      apiMock.onPost('/admin/venues').reply(201, { data: { id: 'v1' } });
      queryClient.setQueryData(['admin-venues', {}], { pages: [] });

      const { result } = renderHook(() => useCreateVenue(), { wrapper });
      act(() => {
        result.current.mutate({ name: 'Mirage', city: 'Brooklyn' });
      });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(JSON.parse(apiMock.history.post[0]?.data as string)).toEqual({
        name: 'Mirage',
        city: 'Brooklyn',
      });
      expect(queryClient.getQueryState(['admin-venues', {}])?.isInvalidated).toBe(true);
    });
  });

  describe('useDeleteVenue', () => {
    it('DELETEs (204) and invalidates the list', async () => {
      apiMock.onDelete('/admin/venues/v1').reply(204);
      queryClient.setQueryData(['admin-venues', {}], { pages: [] });

      const { result } = renderHook(() => useDeleteVenue(), { wrapper });
      act(() => {
        result.current.mutate('v1');
      });

      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(queryClient.getQueryState(['admin-venues', {}])?.isInvalidated).toBe(true);
    });

    it('invalidates the list after a 409 too', async () => {
      apiMock.onDelete('/admin/venues/v1').reply(409, {
        error: { code: 'CONFLICT', message: 'x', details: { eventCount: 1, submissionCount: 0 } },
      });
      queryClient.setQueryData(['admin-venues', {}], { pages: [] });

      const { result } = renderHook(() => useDeleteVenue(), { wrapper });
      act(() => {
        result.current.mutate('v1');
      });

      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(queryClient.getQueryState(['admin-venues', {}])?.isInvalidated).toBe(true);
    });
  });

  describe('conflict helpers', () => {
    it('recognises STALE, duplicate matches, referenced counts and retryable conflicts', () => {
      expect(isStaleConflict(conflict({ reason: 'STALE', updatedAt: MICROS }))).toBe(true);
      expect(isStaleConflict(conflict({ reason: 'DUPLICATE_VENUE', matches: [] }))).toBe(false);
      expect(isStaleConflict(new Error('x'))).toBe(false);

      const matches = [{ id: 'v2', name: 'Mirage', city: 'Brooklyn', similarity: 0.9 }];
      expect(duplicateMatches(conflict({ reason: 'DUPLICATE_VENUE', matches }))).toEqual(matches);
      expect(duplicateMatches(conflict({ reason: 'DUPLICATE_NAME', matches }))).toBeNull();
      expect(duplicateMatches(conflict({ reason: 'STALE' }))).toBeNull();

      expect(venueReferencedCounts(conflict({ eventCount: 2, submissionCount: 1 }))).toEqual({
        eventCount: 2,
        submissionCount: 1,
      });
      expect(venueReferencedCounts(conflict({ eventCount: 2 }))).toBeNull();
      expect(venueReferencedCounts(new Error('x'))).toBeNull();

      expect(isRetryableConflict(conflict(undefined, 'In progress; retry'))).toBe(true);
      expect(isRetryableConflict(conflict({ field: 'slug' }, 'retry'))).toBe(false);
    });
  });
});
