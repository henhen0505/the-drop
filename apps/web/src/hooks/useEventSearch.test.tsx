import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import { apiClient } from '../services/api';
import { useEventSearch } from './useEventSearch';

describe('useEventSearch', () => {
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

  it('trims and lowercases the query, limits to 10, and waits for two characters', async () => {
    apiMock.onGet('/search').reply(200, { data: { events: [], artists: [], venues: [] } });
    const short = renderHook(() => useEventSearch(' a '), { wrapper });
    expect(short.result.current.fetchStatus).toBe('idle');

    const { result } = renderHook(() => useEventSearch('  Warehouse '), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(apiMock.history.get[0]?.params).toEqual({ q: 'warehouse', type: 'event', limit: 10 });
    expect(queryClient.getQueryData(['event-search', 'warehouse'])).toEqual([]);
  });
});
