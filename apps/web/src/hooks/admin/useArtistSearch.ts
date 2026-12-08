import { useQuery } from '@tanstack/react-query';
import type { AutocompleteItem } from '@the-drop/types';
import { api } from '../../services/api';

const MIN_QUERY_LENGTH = 2; // autocompleteSchema: q.min(2)
const RESULT_LIMIT = 10;
// autocompleteSchema's max. Autocomplete has no type filter and ranks artists, events
// and venues together, so ask for the most it allows and keep the artists.
const FETCH_LIMIT = 100;

/** Artist lookup for AdminArtistPicker. It uses the fuzzy GET /search/autocomplete
 * (pg_trgm similarity), so part of a word finds the artist ("E2E Head" finds
 * "E2E Headliner"). The full-text GET /search matches whole words only. */
export function useArtistSearch(query: string) {
  return useQuery({
    queryKey: ['admin-artist-search', query],
    queryFn: async () => {
      const items = await api.get<AutocompleteItem[]>('/search/autocomplete', {
        params: { q: query, limit: FETCH_LIMIT },
      });
      return items.filter((item) => item.type === 'artist').slice(0, RESULT_LIMIT);
    },
    enabled: query.length >= MIN_QUERY_LENGTH,
  });
}
