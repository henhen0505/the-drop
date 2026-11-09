import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { AdminUserDetail, AdminUserListItem, SetUserRoleInput } from '@the-drop/types';
import { api } from '../../services/api';

export interface UseAdminUsersOptions {
  q?: string;
  role?: string;
  limit?: number;
}

/** GET /admin/users -- cursor-paginated user list, filterable by email/name (q) and role. */
export function useAdminUsers(options: UseAdminUsersOptions = {}) {
  return useInfiniteQuery({
    queryKey: ['admin-users', options],
    queryFn: ({ pageParam }) =>
      api.cursor<AdminUserListItem>('/admin/users', {
        params: { ...options, cursor: pageParam },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.cursor ?? undefined,
  });
}

/** GET /admin/users/:id -- one user with auth methods, submission counts and role history. */
export function useAdminUser(id: string | undefined) {
  // The API returns canonical lowercase UUIDs; keying on the same form keeps the detail
  // query and the role mutation's invalidation on one cache entry whatever the URL spelling.
  const canonicalId = id?.toLowerCase();
  return useQuery({
    queryKey: ['admin-user', canonicalId],
    queryFn: () => api.get<AdminUserDetail>(`/admin/users/${canonicalId}`),
    enabled: canonicalId !== undefined,
  });
}

/** PUT /admin/users/:id/role -- resolves with the fresh user detail. */
export function useSetUserRole(id: string) {
  const queryClient = useQueryClient();
  const canonicalId = id.toLowerCase();
  return useMutation({
    mutationFn: (input: SetUserRoleInput) =>
      api.put<AdminUserDetail>(`/admin/users/${canonicalId}/role`, input),
    // onSettled, not onSuccess: after a 403/409 the cached data must be refetched too.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-users'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-user', canonicalId] });
    },
  });
}
