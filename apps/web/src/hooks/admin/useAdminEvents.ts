import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AdminEventDetail,
  AdminEventListItem,
  CreateAdminEventInput,
  MergeEventsInput,
  UpdateAdminEventInput,
} from '@the-drop/types';
import { api, apiClient, toApiRequestError } from '../../services/api';

export interface UseAdminEventsOptions {
  q?: string;
  status?: string;
  stale?: boolean;
}

/** GET /admin/events -- paginated event list for the admin dashboard, filterable
 * by title (q), status, and stale-flag (admin-event.validation.ts listAdminEventsSchema). */
export function useAdminEvents(options: UseAdminEventsOptions = {}) {
  return useInfiniteQuery({
    queryKey: ['admin-events', options],
    queryFn: ({ pageParam }) =>
      api.cursor<AdminEventListItem>('/admin/events', {
        params: { ...options, cursor: pageParam },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.cursor ?? undefined,
  });
}

/** GET /admin/events/:id -- full event detail for the edit form
 * (admin-event.router.ts GET /:id -> admin-event.controller.ts getEvent). */
export function useAdminEvent(id: string | undefined) {
  return useQuery({
    queryKey: ['admin-event', id],
    queryFn: () => api.get<AdminEventDetail>(`/admin/events/${id}`),
    enabled: id !== undefined,
  });
}

/** A listing's title and status for a link or a warning. Report text controls how many of these a page
 * asks for, so it never refetches by itself (no focus refetch, no retries, never stale). Its own key: a
 * write elsewhere does not fan out into one refetch per lookup. */
export function useAdminEventLookup(id: string) {
  const canonicalId = id.toLowerCase();
  return useQuery({
    queryKey: ['admin-event-lookup', canonicalId],
    queryFn: () => api.get<AdminEventDetail>(`/admin/events/${canonicalId}`),
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function useCreateEvent() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateAdminEventInput) =>
      api.post<AdminEventDetail>('/admin/events', input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-events'] });
    },
  });
}

export function useUpdateEvent(id: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: UpdateAdminEventInput) =>
      api.patch<AdminEventDetail>(`/admin/events/${id}`, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-events'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-event', id] });
      // Report views carry the live listing and its updatedAt token.
      void queryClient.invalidateQueries({ queryKey: ['admin-reports'] });
    },
  });
}

export function useDeleteEvent() {
  const queryClient = useQueryClient();
  return useMutation({
    // 204 No Content -- call apiClient directly, not the api.* JSON-unwrapping helpers. The envelope error
    // is rebuilt so a 409 REFERENCED_DRAFT reaches the page with the server's message.
    mutationFn: async (id: string) => {
      try {
        await apiClient.delete(`/admin/events/${id}`);
      } catch (error) {
        throw toApiRequestError(error);
      }
    },
    // onSettled: a 409 or 404 means the cached list is out of date too. Reports name their event.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-events'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-event'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-reports'] });
    },
  });
}

export function useMergeEvents() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: MergeEventsInput) =>
      api.post<AdminEventDetail>('/admin/events/merge', input),
    // onSettled: a merge also closes and repoints reports, and a 409 means the lists are stale too.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-events'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-event'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-reports'] });
    },
  });
}
