import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { ApiRequestError, apiClient } from '../../services/api';
import {
  useAdminPromoterApplications,
  useReviewPromoterApplication,
} from './useAdminPromoterApplications';

const APP_ID = 'abcdefab-abcd-4bcd-8bcd-abcdefabcdef';

describe('admin promoter application hooks', () => {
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

  it('sends the status as a query param and follows the cursor', async () => {
    apiMock
      .onGet('/admin/promoter-applications')
      .replyOnce(200, { data: [{ id: 'a' }], cursor: 'next' })
      .onGet('/admin/promoter-applications')
      .replyOnce(200, { data: [{ id: 'b' }], cursor: null });

    const { result } = renderHook(() => useAdminPromoterApplications({ status: 'REJECTED' }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiMock.history.get[0]?.params).toEqual({
      status: 'REJECTED',
      limit: undefined,
      cursor: undefined,
    });

    expect(result.current.hasNextPage).toBe(true);

    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() => expect(result.current.data?.pages).toHaveLength(2), { timeout: 3000 });
    expect(apiMock.history.get[1]?.params.cursor).toBe('next');
    expect(result.current.hasNextPage).toBe(false);
  });

  it('canonicalises the status so equivalent filters share one cache entry', async () => {
    apiMock.onGet('/admin/promoter-applications').reply(200, { data: [], cursor: null });

    const first = renderHook(() => useAdminPromoterApplications({ status: ' pending ' }), {
      wrapper,
    });
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    const second = renderHook(() => useAdminPromoterApplications({ status: 'PENDING' }), {
      wrapper,
    });
    await waitFor(() => expect(second.result.current.isSuccess).toBe(true));

    const keys = queryClient
      .getQueryCache()
      .getAll()
      .map((query) => query.queryKey);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toEqual([
      'admin-promoter-applications',
      { status: 'PENDING', limit: undefined },
    ]);
  });

  it('PATCHes the decision and invalidates the queue and user queries', async () => {
    apiMock.onPatch(`/admin/promoter-applications/${APP_ID}`).reply(200, { data: { id: APP_ID } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    const { result } = renderHook(() => useReviewPromoterApplication(), { wrapper });
    act(() => {
      result.current.mutate({
        id: APP_ID.toUpperCase(),
        body: { status: 'REJECTED', reviewNotes: 'Need more info' },
      });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(JSON.parse(apiMock.history.patch[0]?.data)).toEqual({
      status: 'REJECTED',
      reviewNotes: 'Need more info',
    });
    const keys = invalidate.mock.calls.map((call) => call[0]?.queryKey);
    expect(keys).toContainEqual(['admin-promoter-applications']);
    expect(keys).toContainEqual(['admin-users']);
    expect(keys).toContainEqual(['admin-user']);
  });

  it('surfaces a retryable 409 and still invalidates the queue', async () => {
    apiMock.onPatch(`/admin/promoter-applications/${APP_ID}`).reply(409, {
      error: {
        code: 'CONFLICT',
        message: 'Another admin changed this user at the same time; retry',
      },
    });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    const { result } = renderHook(() => useReviewPromoterApplication(), { wrapper });
    act(() => {
      result.current.mutate({ id: APP_ID, body: { status: 'APPROVED' } });
    });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(result.current.error).toBeInstanceOf(ApiRequestError);
    expect((result.current.error as ApiRequestError).message).toMatch(/retry/);
    expect(invalidate.mock.calls.map((call) => call[0]?.queryKey)).toContainEqual([
      'admin-promoter-applications',
    ]);
  });
});
