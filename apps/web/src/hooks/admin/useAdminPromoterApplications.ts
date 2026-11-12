import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import type { AdminPromoterApplicationView, ReviewPromoterApplicationInput } from '@the-drop/types';
import { api } from '../../services/api';

export interface UseAdminPromoterApplicationsOptions {
  status?: string;
  limit?: number;
}

/** GET /admin/promoter-applications -- review queue, oldest first. Server default is PENDING. */
export function useAdminPromoterApplications(options: UseAdminPromoterApplicationsOptions = {}) {
  // Canonical params so equivalent filters ('pending', ' PENDING ') share one cache entry.
  const status = options.status?.trim().toUpperCase() || undefined;
  const params = { status, limit: options.limit };
  return useInfiniteQuery({
    queryKey: ['admin-promoter-applications', params],
    queryFn: ({ pageParam }) =>
      api.cursor<AdminPromoterApplicationView>('/admin/promoter-applications', {
        params: { ...params, cursor: pageParam },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.cursor ?? undefined,
  });
}

/** PATCH /admin/promoter-applications/:id -- approve or reject a pending application. */
export function useReviewPromoterApplication() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, body }: { id: string; body: ReviewPromoterApplicationInput }) =>
      api.patch<AdminPromoterApplicationView>(
        `/admin/promoter-applications/${id.toLowerCase()}`,
        body,
      ),
    // onSettled: after a 409 (already reviewed / deadlock) the queue is stale too. Approval
    // changes the applicant's role, so every cached user list and detail is refetched.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-promoter-applications'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-users'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-user'] });
    },
  });
}
