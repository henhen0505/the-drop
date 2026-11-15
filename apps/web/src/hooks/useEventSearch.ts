import { useQuery } from '@tanstack/react-query';
import type { SearchResult } from '@the-drop/types';
import { api } from '../services/api';

// Matches search.validation.ts: q.min(2).
export const EVENT_SEARCH_MIN_LENGTH = 2;
const RESULT_LIMIT = 10;

/** Trimmed and lowercased so equivalent inputs share one cache entry. */
export function canonicalSearchText(value: string): string {
  return value.trim().toLowerCase();
}

/** Event lookup for the report dialog's duplicate picker, via GET /search?type=event (PUBLISHED only). */
export function useEventSearch(query: string) {
  const q = canonicalSearchText(query);
  return useQuery({
    queryKey: ['event-search', q],
    queryFn: async () => {
      const result = await api.get<SearchResult>('/search', {
        params: { q, type: 'event', limit: RESULT_LIMIT },
      });
      return result.events;
    },
    enabled: q.length >= EVENT_SEARCH_MIN_LENGTH,
  });
}
