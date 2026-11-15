import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AdminVenueDetail,
  AdminVenueListItem,
  ConflictReason,
  CreateAdminVenueInput,
  DuplicateConflictDetails,
  UpdateAdminVenueInput,
  VenueReferencedConflictDetails,
} from '@the-drop/types';
import { api, apiClient, conflictDetails, toApiRequestError } from '../../services/api';
import { isUuid } from '../../utils/uuid';

export type MissingFilter = 'coordinates' | 'timezone';

export interface UseAdminVenuesOptions {
  q?: string;
  city?: string;
  missing?: MissingFilter;
}

/** GET /admin/venues -- cursor-paginated venue list. The filters are canonicalised (q and city trimmed
 * and lowercased, blanks dropped; the server matches both case-insensitively) so equivalent filters
 * share one cache entry. */
export function useAdminVenues(options: UseAdminVenuesOptions = {}) {
  const params = {
    q: options.q?.trim().toLowerCase() || undefined,
    city: options.city?.trim().toLowerCase() || undefined,
    missing: options.missing || undefined,
  };
  return useInfiniteQuery({
    queryKey: ['admin-venues', params],
    queryFn: ({ pageParam }) =>
      api.cursor<AdminVenueListItem>('/admin/venues', {
        params: { ...params, cursor: pageParam },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.cursor ?? undefined,
  });
}

/** GET /admin/venues/:id -- the full venue for the edit form. Not sent for a non-UUID id. */
export function useAdminVenue(id: string | undefined) {
  const canonicalId = id?.toLowerCase();
  return useQuery({
    queryKey: ['admin-venue', canonicalId],
    queryFn: () => api.get<AdminVenueDetail>(`/admin/venues/${canonicalId}`),
    enabled: isUuid(canonicalId),
  });
}

export function useCreateVenue() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateAdminVenueInput) =>
      api.post<AdminVenueDetail>('/admin/venues', input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-venues'] });
    },
  });
}

/** PATCH /admin/venues/:id. `input.expectedUpdatedAt` is the opaque `updatedAt` string of the
 * loaded snapshot; it is sent as given (a JS Date would truncate its microseconds). */
export function useUpdateVenue(id: string) {
  const queryClient = useQueryClient();
  const canonicalId = id.toLowerCase();
  return useMutation({
    mutationFn: (input: UpdateAdminVenueInput) =>
      api.patch<AdminVenueDetail>(`/admin/venues/${canonicalId}`, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-venues'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-venue', canonicalId] });
    },
  });
}

export function useDeleteVenue() {
  const queryClient = useQueryClient();
  return useMutation({
    // 204 No Content -- call apiClient directly, not the api.* JSON-unwrapping helpers.
    mutationFn: async (id: string) => {
      try {
        await apiClient.delete(`/admin/venues/${id.toLowerCase()}`);
      } catch (error) {
        throw toApiRequestError(error);
      }
    },
    // onSettled: a 409 or 404 means the cached list is out of date too.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-venues'] });
    },
  });
}

// Typed against ConflictReason so a rename there breaks this build (a runtime import from the
// CommonJS types package would break vite build).
const DUPLICATE_VENUE_REASON: ConflictReason = 'DUPLICATE_VENUE';

/** The matches of a 409 DUPLICATE_VENUE, or null for any other error. */
export function duplicateMatches(error: unknown): DuplicateConflictDetails['matches'] | null {
  const details = conflictDetails(error);
  if (details?.reason !== DUPLICATE_VENUE_REASON || !Array.isArray(details.matches)) return null;
  return details.matches as DuplicateConflictDetails['matches'];
}

/** The counts of the 409 that blocks deleting a referenced venue, or null for any other error. */
export function venueReferencedCounts(error: unknown): VenueReferencedConflictDetails | null {
  const details = conflictDetails(error);
  return typeof details?.eventCount === 'number' && typeof details.submissionCount === 'number'
    ? { eventCount: details.eventCount, submissionCount: details.submissionCount }
    : null;
}
