import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { ApiRequestError, apiClient } from '../../services/api';
import { useAdminUser, useAdminUsers, useSetUserRole } from './useAdminUsers';

const USER_ID = '11111111-1111-4111-8111-111111111111';

function userItem(id: string) {
  return {
    id,
    email: `${id}@example.com`,
    displayName: id,
    avatarUrl: null,
    role: 'USER',
    emailVerified: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    roleChangedAt: null,
  };
}

describe('admin users hooks', () => {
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

  it('sends q and role as query params and omits unset filters', async () => {
    apiMock.onGet('/admin/users').reply(200, { data: [], cursor: null });

    const { result } = renderHook(() => useAdminUsers({ q: 'alex', role: 'PROMOTER' }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiMock.history.get[0]?.params).toEqual({
      q: 'alex',
      role: 'PROMOTER',
      cursor: undefined,
    });
  });

  it('follows the cursor across pages and stops when it is null', async () => {
    apiMock
      .onGet('/admin/users')
      .replyOnce(200, { data: [userItem('a')], cursor: 'next-cursor' })
      .onGet('/admin/users')
      .replyOnce(200, { data: [userItem('b')], cursor: null });

    const { result } = renderHook(() => useAdminUsers(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true), { timeout: 3000 });
    expect(result.current.hasNextPage).toBe(true);

    await act(async () => {
      await result.current.fetchNextPage();
    });

    await waitFor(() => expect(result.current.data?.pages).toHaveLength(2), {
      timeout: 3000,
    });
    expect(apiMock.history.get[1]?.params.cursor).toBe('next-cursor');
    expect(result.current.data?.pages.flatMap((page) => page.data.map((u) => u.id))).toEqual([
      'a',
      'b',
    ]);
    expect(result.current.hasNextPage).toBe(false);
  });

  it('does not fetch a user until an id is given', () => {
    const { result } = renderHook(() => useAdminUser(undefined), { wrapper });
    expect(result.current.fetchStatus).toBe('idle');
    expect(apiMock.history.get).toHaveLength(0);
  });

  it('PUTs the role and reason, then invalidates the list and that user', async () => {
    apiMock.onPut(`/admin/users/${USER_ID}/role`).reply(200, {
      data: { ...userItem(USER_ID), role: 'PROMOTER' },
    });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    const { result } = renderHook(() => useSetUserRole(USER_ID), { wrapper });
    act(() => {
      result.current.mutate({ role: 'PROMOTER', reason: 'Verified organizer' });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(JSON.parse(apiMock.history.put[0]?.data)).toEqual({
      role: 'PROMOTER',
      reason: 'Verified organizer',
    });
    const keys = invalidate.mock.calls.map((call) => call[0]?.queryKey);
    expect(keys).toContainEqual(['admin-users']);
    expect(keys).toContainEqual(['admin-user', USER_ID]);
  });

  it('omits reason from the body when none is given', async () => {
    apiMock.onPut(`/admin/users/${USER_ID}/role`).reply(200, { data: userItem(USER_ID) });

    const { result } = renderHook(() => useSetUserRole(USER_ID), { wrapper });
    act(() => {
      result.current.mutate({ role: 'USER' });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(JSON.parse(apiMock.history.put[0]?.data)).toEqual({ role: 'USER' });
  });

  it('surfaces the server message and status on a 409 conflict', async () => {
    apiMock.onPut(`/admin/users/${USER_ID}/role`).reply(409, {
      error: {
        code: 'CONFLICT',
        message: 'Another admin changed this user at the same time; retry',
      },
    });

    const { result } = renderHook(() => useSetUserRole(USER_ID), { wrapper });
    act(() => {
      result.current.mutate({ role: 'PROMOTER' });
    });
    await waitFor(() => expect(result.current.isError).toBe(true));

    const error = result.current.error;
    expect(error).toBeInstanceOf(ApiRequestError);
    expect((error as ApiRequestError).status).toBe(409);
    expect((error as ApiRequestError).message).toMatch(/retry/);
  });
});
