import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../services/api';
import {
  MY_REPORTS_LIST_KEY,
  myReportsForEventKey,
  useCreateReport,
  useMyOpenReportForEvent,
  useMyReports,
} from './useReports';

const EVENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('useReports', () => {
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

  describe('useMyOpenReportForEvent', () => {
    it('canonicalises the event id in the key and the request', async () => {
      apiMock.onGet('/users/me/reports').reply(200, { data: [], cursor: null });
      const { result } = renderHook(() => useMyOpenReportForEvent(`  ${EVENT_ID.toUpperCase()} `), {
        wrapper,
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));

      expect(apiMock.history.get[0]?.params).toEqual({
        eventId: EVENT_ID,
        status: 'OPEN',
        limit: 1,
      });
      expect(queryClient.getQueryData(myReportsForEventKey(EVENT_ID))).toBeNull();
      expect(result.current.data).toBeNull();
    });

    it('sends nothing for an id that is not a uuid', () => {
      const { result } = renderHook(() => useMyOpenReportForEvent('not-a-uuid'), { wrapper });
      expect(result.current.fetchStatus).toBe('idle');
      expect(apiMock.history.get).toHaveLength(0);
    });
  });

  describe('useCreateReport', () => {
    function seed() {
      queryClient.setQueryData(myReportsForEventKey(EVENT_ID), null);
      queryClient.setQueryData(MY_REPORTS_LIST_KEY, { pages: [], pageParams: [] });
    }

    function invalidated() {
      return [myReportsForEventKey(EVENT_ID), MY_REPORTS_LIST_KEY].map(
        (key) => queryClient.getQueryCache().find({ queryKey: key })?.state.isInvalidated,
      );
    }

    it('invalidates the event lookup and the list after a success', async () => {
      apiMock.onPost(`/events/${EVENT_ID}/reports`).reply(201, { data: { id: 'r1' } });
      seed();
      const { result } = renderHook(() => useCreateReport(EVENT_ID), { wrapper });
      await act(async () => {
        await result.current.mutateAsync({ reason: 'SPAM' });
      });
      expect(invalidated()).toEqual([true, true]);
      expect(JSON.parse(apiMock.history.post[0]?.data as string)).toEqual({ reason: 'SPAM' });
    });

    it('invalidates both after a 409 as well', async () => {
      apiMock
        .onPost(`/events/${EVENT_ID}/reports`)
        .reply(409, { error: { code: 'CONFLICT', message: 'x', details: { reportId: 'r1' } } });
      seed();
      const { result } = renderHook(() => useCreateReport(EVENT_ID), { wrapper });
      await act(async () => {
        await result.current.mutateAsync({ reason: 'SPAM' }).catch(() => undefined);
      });
      expect(invalidated()).toEqual([true, true]);
    });
  });

  describe('useMyReports', () => {
    it('pages with the cursor and stops when it is null', async () => {
      apiMock.onGet('/users/me/reports').reply((config) => {
        const cursor = (config.params as { cursor?: string }).cursor;
        return cursor === undefined
          ? [200, { data: [{ id: 'r1' }], cursor: 'c1' }]
          : [200, { data: [{ id: 'r2' }], cursor: null }];
      });
      const { result } = renderHook(() => useMyReports(), { wrapper });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(result.current.hasNextPage).toBe(true);

      await act(async () => {
        await result.current.fetchNextPage();
      });
      expect(apiMock.history.get[1]?.params).toEqual({ limit: 20, cursor: 'c1' });
      await waitFor(() =>
        expect(result.current.data?.pages.flatMap((page) => page.data)).toHaveLength(2),
      );
      expect(result.current.hasNextPage).toBe(false);
    });
  });
});
