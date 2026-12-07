import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { User } from '@the-drop/types';
import { api } from '../services/api';
import { getSessionEpoch } from '../services/token-store';
import { useAuth } from './useAuth';

/** GET/PATCH /users/me. On a successful save, also updates the auth
 * store's cached user so the header's displayName stays in sync. */
export function useProfile() {
  const queryClient = useQueryClient();
  const { updateUser } = useAuth();

  const query = useQuery({
    queryKey: ['profile'],
    queryFn: () => api.get<User>('/users/me'),
  });

  const updateMutation = useMutation({
    mutationFn: (data: Partial<User>) => api.patch<User>('/users/me', data),
    onMutate: () => getSessionEpoch(),
    onSuccess: (profile, _data, startedInEpoch) => {
      // The session changed while the save was in flight (logout, or another account signed in):
      // the result belongs to the old account and must not touch the new state.
      if (getSessionEpoch() !== startedInEpoch) return;
      updateUser(profile);
      return queryClient.invalidateQueries({ queryKey: ['profile'] });
    },
  });

  return {
    profile: query.data,
    isLoading: query.isLoading,
    isError: query.isError,
    update: updateMutation.mutate,
    isUpdating: updateMutation.isPending,
    updateError: updateMutation.error,
  };
}
