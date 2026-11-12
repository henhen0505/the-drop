import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { ApiRequestError, apiClient } from '../services/api';
import { useApplyForPromoter, usePromoterStatus } from './usePromoterStatus';

describe('promoter status hooks', () => {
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

  it('GETs /users/me/promoter under the promoter-status key', async () => {
    const status = {
      role: 'USER',
      application: null,
      vetting: null,
      canApply: true,
      reapplyAfter: null,
    };
    apiMock.onGet('/users/me/promoter').reply(200, { data: status });

    const { result } = renderHook(() => usePromoterStatus(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(status);
    expect(queryClient.getQueryData(['promoter-status'])).toEqual(status);
  });

  it('POSTs the application body and invalidates the status', async () => {
    apiMock.onPost('/users/me/promoter-application').reply(201, { data: { id: 'a1' } });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    const { result } = renderHook(() => useApplyForPromoter(), { wrapper });
    act(() => {
      result.current.mutate({ organizationName: 'Org', websiteUrl: 'https://example.com' });
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(JSON.parse(apiMock.history.post[0]?.data)).toEqual({
      organizationName: 'Org',
      websiteUrl: 'https://example.com',
    });
    expect(invalidate.mock.calls.map((call) => call[0]?.queryKey)).toContainEqual([
      'promoter-status',
    ]);
  });

  it('surfaces a 409 message and still invalidates the status', async () => {
    apiMock.onPost('/users/me/promoter-application').reply(409, {
      error: { code: 'CONFLICT', message: 'You already have a pending application' },
    });
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');

    const { result } = renderHook(() => useApplyForPromoter(), { wrapper });
    act(() => {
      result.current.mutate({ organizationName: 'Org', socialUrl: 'https://example.com/x' });
    });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(result.current.error).toBeInstanceOf(ApiRequestError);
    expect((result.current.error as ApiRequestError).status).toBe(409);
    expect(invalidate.mock.calls.map((call) => call[0]?.queryKey)).toContainEqual([
      'promoter-status',
    ]);
  });
});
