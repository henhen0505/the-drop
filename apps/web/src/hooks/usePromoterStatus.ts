import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  CreatePromoterApplicationInput,
  PromoterApplicationView,
  PromoterStatus,
} from '@the-drop/types';
import { api } from '../services/api';

export const PROMOTER_STATUS_KEY = ['promoter-status'] as const;

/** GET /users/me/promoter -- role, latest application, vetting progress, apply eligibility. */
export function usePromoterStatus() {
  return useQuery({
    queryKey: PROMOTER_STATUS_KEY,
    queryFn: () => api.get<PromoterStatus>('/users/me/promoter'),
  });
}

/** POST /users/me/promoter-application -- resolves with the new PENDING application. */
export function useApplyForPromoter() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreatePromoterApplicationInput) =>
      api.post<PromoterApplicationView>('/users/me/promoter-application', input),
    // onSettled, not onSuccess: a 409 (pending/cooldown/already promoter) means the cached
    // status is stale and must be refetched too.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: PROMOTER_STATUS_KEY });
    },
  });
}
