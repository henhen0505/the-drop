import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { ApiRequestError, apiClient } from '../../services/api';
import {
  useAdminEventLookup,
  useAdminEvents,
  useDeleteEvent,
  useMergeEvents,
  useUpdateEvent,
} from './useAdminEvents';

describe('useAdminEvents', () => {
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

  it('round-trips q/status/stale filters as GET /admin/events query params', async () => {
    apiMock.onGet('/admin/events').reply(200, { data: [], cursor: null });

    const { result } = renderHook(
      () => useAdminEvents({ q: 'bass fest', status: 'PUBLISHED', stale: true }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiMock.history.get[0]?.params).toEqual({
      q: 'bass fest',
      status: 'PUBLISHED',
      stale: true,
      cursor: undefined,
    });
  });

  it('omits filters that are left unset', async () => {
    apiMock.onGet('/admin/events').reply(200, { data: [], cursor: null });

    const { result } = renderHook(() => useAdminEvents(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(apiMock.history.get[0]?.params.q).toBeUndefined();
    expect(apiMock.history.get[0]?.params.status).toBeUndefined();
    expect(apiMock.history.get[0]?.params.stale).toBeUndefined();
  });
});

describe('useDeleteEvent', () => {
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

  it('DELETEs (204, no body) to /admin/events/:id and invalidates the list cache', async () => {
    apiMock.onDelete('/admin/events/e1').reply(204);
    queryClient.setQueryData(['admin-events', {}], { pages: [{ data: [], cursor: null }] });

    const { result } = renderHook(() => useDeleteEvent(), { wrapper });

    act(() => {
      result.current.mutate('e1');
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiMock.history.delete).toHaveLength(1);
    expect(queryClient.getQueryState(['admin-events', {}])?.isInvalidated).toBe(true);
  });

  it('on a 409 REFERENCED_DRAFT keeps the details on an ApiRequestError and still refreshes the caches', async () => {
    apiMock.onDelete('/admin/events/e1').reply(409, {
      error: {
        code: 'CONFLICT',
        message:
          "This draft is linked to 0 ingestion records / 0 submissions / 2 reports, so it can't be deleted. It stays unpublished.",
        details: {
          reason: 'REFERENCED_DRAFT',
          ingestionCount: 0,
          submissionCount: 0,
          reportCount: 2,
        },
      },
    });
    queryClient.setQueryData(['admin-events', {}], { pages: [] });
    queryClient.setQueryData(['admin-event', 'e1'], { id: 'e1' });
    queryClient.setQueryData(['admin-reports', 'queue', {}], { pages: [] });

    const { result } = renderHook(() => useDeleteEvent(), { wrapper });
    act(() => {
      result.current.mutate('e1');
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(ApiRequestError);
    expect(result.current.error).toMatchObject({
      status: 409,
      details: { reason: 'REFERENCED_DRAFT', reportCount: 2 },
    });
    expect(queryClient.getQueryState(['admin-events', {}])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['admin-event', 'e1'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['admin-reports', 'queue', {}])?.isInvalidated).toBe(true);
  });

  it('refreshes the event and report caches on success too', async () => {
    apiMock.onDelete('/admin/events/e1').reply(204);
    queryClient.setQueryData(['admin-event', 'e1'], { id: 'e1' });
    queryClient.setQueryData(['admin-reports', 'queue', {}], { pages: [] });

    const { result } = renderHook(() => useDeleteEvent(), { wrapper });
    act(() => {
      result.current.mutate('e1');
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(queryClient.getQueryState(['admin-event', 'e1'])?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(['admin-reports', 'queue', {}])?.isInvalidated).toBe(true);
  });
});

describe('useAdminEventLookup', () => {
  let apiMock: MockAdapter;
  let queryClient: QueryClient;
  const ID = 'abcdefab-abcd-4bcd-8bcd-abcdefabcdef';

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    queryClient = new QueryClient();
  });

  afterEach(() => {
    apiMock.restore();
  });

  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }

  const options = () =>
    queryClient.getQueryCache().find({ queryKey: ['admin-event-lookup', ID] })?.observers[0]
      ?.options;

  it('never refetches or retries by itself: reports control how many of these a page makes', async () => {
    apiMock
      .onGet(`/admin/events/${ID}`)
      .reply(200, { data: { id: ID, title: 'T', status: 'DRAFT' } });
    const { result } = renderHook(() => useAdminEventLookup(ID.toUpperCase()), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(options()).toMatchObject({ refetchOnWindowFocus: false, retry: false });
    expect(options()?.staleTime).toBe(Infinity);
  });

  it('is served from cache on a second mount', async () => {
    apiMock
      .onGet(`/admin/events/${ID}`)
      .reply(200, { data: { id: ID, title: 'T', status: 'DRAFT' } });
    const first = renderHook(() => useAdminEventLookup(ID), { wrapper });
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    first.unmount();

    const second = renderHook(() => useAdminEventLookup(ID), { wrapper });
    expect(second.result.current.data?.title).toBe('T');
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    expect(apiMock.history.get).toHaveLength(1);
  });

  it('a failure is one request, not four', async () => {
    apiMock.onGet(`/admin/events/${ID}`).reply(500);
    const { result } = renderHook(() => useAdminEventLookup(ID), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(apiMock.history.get).toHaveLength(1);
  });
});

describe('useMergeEvents', () => {
  let apiMock: MockAdapter;
  let queryClient: QueryClient;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(['admin-events', {}], { pages: [] });
    queryClient.setQueryData(['admin-event', 'e1'], { id: 'e1' });
    queryClient.setQueryData(['admin-reports', 'event', 'e1', 'OPEN'], { pages: [] });
  });

  afterEach(() => {
    apiMock.restore();
  });

  function wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }

  const input = { keepEventId: 'e1', mergeEventId: 'e2' };
  const invalidated = () => [
    queryClient.getQueryState(['admin-events', {}])?.isInvalidated,
    queryClient.getQueryState(['admin-event', 'e1'])?.isInvalidated,
    queryClient.getQueryState(['admin-reports', 'event', 'e1', 'OPEN'])?.isInvalidated,
  ];

  it('refreshes events, the event detail and the reports on success', async () => {
    apiMock.onPost('/admin/events/merge').reply(200, { data: { id: 'e1' } });
    const { result } = renderHook(() => useMergeEvents(), { wrapper });
    act(() => {
      result.current.mutate(input);
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(invalidated()).toEqual([true, true, true]);
  });

  it('refreshes them on a 409 too', async () => {
    apiMock.onPost('/admin/events/merge').reply(409, {
      error: { code: 'CONFLICT', message: 'Another change was in progress; retry' },
    });
    const { result } = renderHook(() => useMergeEvents(), { wrapper });
    act(() => {
      result.current.mutate(input);
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(invalidated()).toEqual([true, true, true]);
  });
});

describe('useUpdateEvent', () => {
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

  it('PATCHes /admin/events/:id with expectedUpdatedAt and only the fields given, and invalidates caches', async () => {
    apiMock.onPatch('/admin/events/e1').reply(200, { data: { id: 'e1' } });
    queryClient.setQueryData(['admin-event', 'e1'], { id: 'e1' });
    queryClient.setQueryData(['admin-reports', 'event', 'e1', 'OPEN'], { pages: [] });

    const { result } = renderHook(() => useUpdateEvent('e1'), { wrapper });

    act(() => {
      result.current.mutate({ expectedUpdatedAt: '2026-09-01T00:00:00.000Z', description: null });
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(JSON.parse(apiMock.history.patch[0]?.data as string)).toEqual({
      expectedUpdatedAt: '2026-09-01T00:00:00.000Z',
      description: null,
    });
    expect(queryClient.getQueryState(['admin-event', 'e1'])?.isInvalidated).toBe(true);
    // Report views carry the live listing and its updatedAt token.
    expect(queryClient.getQueryState(['admin-reports', 'event', 'e1', 'OPEN'])?.isInvalidated).toBe(
      true,
    );
  });

  it('surfaces a 409 STALE as an ApiRequestError carrying the reason and status', async () => {
    apiMock.onPatch('/admin/events/e1').reply(409, {
      error: {
        code: 'CONFLICT',
        message: 'stale',
        details: { reason: 'STALE', updatedAt: '2026-09-02T00:00:00.000Z' },
      },
    });

    const { result } = renderHook(() => useUpdateEvent('e1'), { wrapper });

    act(() => {
      result.current.mutate({ expectedUpdatedAt: '2026-09-01T00:00:00.000Z', title: 'x' });
    });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toMatchObject({
      status: 409,
      code: 'CONFLICT',
      details: { reason: 'STALE' },
    });
  });
});
