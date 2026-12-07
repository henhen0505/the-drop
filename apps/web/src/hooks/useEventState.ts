import { useState, useSyncExternalStore } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { EventDetail, EventStateResponse, UserEventState } from '@the-drop/types';
import { api, apiClient } from '../services/api';
import { getSessionEpoch } from '../services/token-store';

/** Finds any cached EventDetail (keyed `['event', slug]`) whose `id` matches,
 * to read the displayed state without needing the slug. */
function findCachedUserState(
  queryClient: ReturnType<typeof useQueryClient>,
  eventId: string,
): UserEventState | null {
  const cached = queryClient.getQueriesData<EventDetail>({ queryKey: ['event'] });
  for (const [, data] of cached) {
    if (data && data.id === eventId) {
      return (data.userState as UserEventState | null) ?? null;
    }
  }
  return null;
}

/** Set/clear the signed-in user's saved state (INTERESTED/GOING/HAVE_TICKET)
 * for a single event, via PUT/DELETE /events/:id/state. */
export function useEventState(eventId: string) {
  const queryClient = useQueryClient();
  // Derived from the event query's cache entry on every change (not copied once), so a cache
  // clear or refetch (logout, account switch) is reflected. `override` only covers a mutation
  // result while no cached event matches; it is ignored as soon as the cached value moves.
  const cachedState = useSyncExternalStore(
    (onChange) => queryClient.getQueryCache().subscribe(onChange),
    () => findCachedUserState(queryClient, eventId),
  );
  const [override, setOverride] = useState<{
    base: UserEventState | null;
    value: UserEventState | null;
  } | null>(null);
  const currentState = override && override.base === cachedState ? override.value : cachedState;

  function applyResult(nextState: UserEventState | null, startedInEpoch: number) {
    // The session changed while the request was in flight (logout, or another account signed
    // in): its result belongs to the old account and must not touch the new one's cache.
    if (getSessionEpoch() !== startedInEpoch) return;
    setOverride({ base: cachedState, value: nextState });
    syncEventCache(nextState);
  }

  function syncEventCache(nextState: UserEventState | null) {
    queryClient.setQueriesData<EventDetail>({ queryKey: ['event'] }, (old) =>
      old && old.id === eventId ? { ...old, userState: nextState } : old,
    );
    void queryClient.invalidateQueries({ queryKey: ['event'] });
    void queryClient.invalidateQueries({ queryKey: ['my-raves'] });
  }

  const setStateMutation = useMutation({
    mutationFn: (state: UserEventState) =>
      api.put<EventStateResponse>(`/events/${eventId}/state`, { state }),
    onMutate: () => getSessionEpoch(),
    onSuccess: (result, _state, startedInEpoch) => applyResult(result.state, startedInEpoch),
  });

  const clearStateMutation = useMutation({
    // 204 No Content -- call apiClient directly, not the api.* JSON-unwrapping helpers.
    mutationFn: () => apiClient.delete(`/events/${eventId}/state`),
    onMutate: () => getSessionEpoch(),
    onSuccess: (_result, _vars, startedInEpoch) => applyResult(null, startedInEpoch),
  });

  return {
    currentState,
    setState: setStateMutation.mutate,
    clearState: clearStateMutation.mutate,
    isPending: setStateMutation.isPending || clearStateMutation.isPending,
    isError: setStateMutation.isError || clearStateMutation.isError,
  };
}
