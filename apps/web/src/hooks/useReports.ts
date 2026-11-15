import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { CreateReportInput, MyReportView } from '@the-drop/types';
import { api } from '../services/api';
import { isUuid } from '../utils/uuid';

/** Prefix of every "my reports" query; invalidating it covers the list and each per-event lookup. */
export const MY_REPORTS_KEY = ['my-reports'] as const;
export const MY_REPORTS_LIST_KEY = [...MY_REPORTS_KEY, 'list'] as const;

export const MY_REPORTS_PAGE_SIZE = 20;

/** Filters are trimmed and lowercased so equivalent inputs share one cache entry. */
function canonical(value: string): string {
  return value.trim().toLowerCase();
}

export function myReportsForEventKey(eventId: string) {
  return [...MY_REPORTS_KEY, 'event', canonical(eventId)] as const;
}

/** The caller's OPEN report on one event, if any (GET /users/me/reports?eventId=&status=OPEN). */
export function useMyOpenReportForEvent(eventId: string) {
  const id = canonical(eventId);
  return useQuery({
    queryKey: myReportsForEventKey(id),
    queryFn: async () => {
      const page = await api.cursor<MyReportView>('/users/me/reports', {
        params: { eventId: id, status: 'OPEN', limit: 1 },
      });
      return page.data[0] ?? null;
    },
    enabled: isUuid(id),
  });
}

/** The caller's reports, newest first, cursor-paged. */
export function useMyReports() {
  return useInfiniteQuery({
    queryKey: MY_REPORTS_LIST_KEY,
    queryFn: ({ pageParam }) =>
      api.cursor<MyReportView>('/users/me/reports', {
        params: { limit: MY_REPORTS_PAGE_SIZE, cursor: pageParam },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.cursor ?? undefined,
  });
}

/** POST /events/:id/reports. */
export function useCreateReport(eventId: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateReportInput) =>
      api.post<MyReportView>(`/events/${eventId}/reports`, input),
    // onSettled, not onSuccess: a 409 means the cached open-report state is stale too.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: MY_REPORTS_KEY });
    },
  });
}
