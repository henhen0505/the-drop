import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import MockAdapter from 'axios-mock-adapter';
import type { AutocompleteItem } from '@the-drop/types';
import { apiClient } from '../../services/api';
import { AdminArtistPicker } from './AdminArtistPicker';

function item(type: AutocompleteItem['type'], id: string, name: string): AutocompleteItem {
  return { type, id, name, slug: id, subtitle: '', similarity: 0.5 };
}

describe('AdminArtistPicker', () => {
  let apiMock: MockAdapter;

  beforeEach(() => {
    apiMock = new MockAdapter(apiClient);
  });

  afterEach(() => {
    apiMock.restore();
  });

  it('finds an artist from part of a word, and lists only artists', async () => {
    apiMock.onGet('/search/autocomplete').reply(200, {
      data: [
        item('event', 'ev1', 'E2E Headliner Live'),
        item('artist', 'a1', 'E2E Headliner'),
        item('venue', 'v1', 'E2E Head Office'),
      ],
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <AdminArtistPicker selected={[]} onChange={() => {}} />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByPlaceholderText('Search artists'), {
      target: { value: 'E2E Head' },
    });

    expect(await screen.findByRole('button', { name: 'E2E Headliner' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'E2E Headliner Live' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'E2E Head Office' })).not.toBeInTheDocument();
    expect(apiMock.history.get).toHaveLength(1);
    expect(apiMock.history.get[0]?.params).toEqual({ q: 'E2E Head', limit: 100 });
  });
});
