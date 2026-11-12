import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  AdminArtistDetail,
  AdminArtistListItem,
  CreateAdminArtistInput,
  ConflictReason,
  DuplicateConflictDetails,
  UniqueFieldConflictDetails,
  UpdateAdminArtistInput,
} from '@the-drop/types';
import { api, apiClient, ApiRequestError, toApiRequestError } from '../../services/api';

export interface UseAdminArtistsOptions {
  q?: string;
  confidence?: string;
  hasSpotify?: boolean;
}

/** Mirrors the fields of the API's IngestResult (ingestion.service.ts) that the admin UI reads. */
export interface ArtistRefreshResult {
  artistId: string;
  name: string;
  slug: string;
  isNew: boolean;
  /** Fields the refresh left alone because an admin owns them. */
  skippedLocked?: string[];
  nullsPreserved?: string[];
}

/** GET /admin/artists -- cursor-paginated artist list. The filters are canonicalised (q trimmed and
 * lowercased, blank dropped) so equivalent filters share one cache entry; q is a case-insensitive match. */
export function useAdminArtists(options: UseAdminArtistsOptions = {}) {
  const params = {
    q: options.q?.trim().toLowerCase() || undefined,
    confidence: options.confidence || undefined,
    hasSpotify: options.hasSpotify,
  };
  return useInfiniteQuery({
    queryKey: ['admin-artists', params],
    queryFn: ({ pageParam }) =>
      api.cursor<AdminArtistListItem>('/admin/artists', {
        params: { ...params, cursor: pageParam },
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.cursor ?? undefined,
  });
}

/** GET /admin/artists/:id -- the full artist for the edit form. */
export function useAdminArtist(id: string | undefined) {
  const canonicalId = id?.toLowerCase();
  return useQuery({
    queryKey: ['admin-artist', canonicalId],
    queryFn: () => api.get<AdminArtistDetail>(`/admin/artists/${canonicalId}`),
    enabled: isArtistId(canonicalId),
  });
}

export function useCreateArtist() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateAdminArtistInput) =>
      api.post<AdminArtistDetail>('/admin/artists', input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-artists'] });
    },
  });
}

/** PATCH /admin/artists/:id. `input.expectedUpdatedAt` is the opaque `updatedAt` string of the
 * loaded snapshot; it is sent as given (a JS Date would truncate its microseconds). */
export function useUpdateArtist(id: string) {
  const queryClient = useQueryClient();
  const canonicalId = id.toLowerCase();
  return useMutation({
    mutationFn: (input: UpdateAdminArtistInput) =>
      api.patch<AdminArtistDetail>(`/admin/artists/${canonicalId}`, input),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-artists'] });
      void queryClient.invalidateQueries({ queryKey: ['admin-artist', canonicalId] });
    },
  });
}

export function useDeleteArtist() {
  const queryClient = useQueryClient();
  return useMutation({
    // 204 No Content -- call apiClient directly, not the api.* JSON-unwrapping helpers.
    mutationFn: async (id: string) => {
      try {
        await apiClient.delete(`/admin/artists/${id.toLowerCase()}`);
      } catch (error) {
        throw toApiRequestError(error);
      }
    },
    // onSettled: a 409 or 404 means the cached list is out of date too.
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-artists'] });
    },
  });
}

/** POST /artists/ingest/spotify/:spotifyId -- re-pull a linked artist's Spotify data. The caller
 * refetches the artist itself afterwards and resets its form baseline. */
export function useRefreshArtistFromSpotify() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (spotifyId: string) =>
      api.post<ArtistRefreshResult>(`/artists/ingest/spotify/${encodeURIComponent(spotifyId)}`),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-artists'] });
    },
  });
}

function conflictDetails(error: unknown): Record<string, unknown> | undefined {
  if (!(error instanceof ApiRequestError) || error.status !== 409) return undefined;
  const details = error.details;
  return typeof details === 'object' && details !== null && !Array.isArray(details)
    ? (details as Record<string, unknown>)
    : undefined;
}

// Typed against ConflictReason so a rename there breaks this build (a runtime import from the
// CommonJS types package would break vite build).
const STALE_REASON: ConflictReason = 'STALE';
const DUPLICATE_NAME_REASON: ConflictReason = 'DUPLICATE_NAME';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True for a well-formed UUID; the detail query is not sent for anything else. */
function isArtistId(value: string | undefined): value is string {
  return value !== undefined && UUID.test(value);
}

/** 409 whose details.reason is 'STALE': the row changed since it was loaded. */
export function isStaleConflict(error: unknown): boolean {
  return conflictDetails(error)?.reason === STALE_REASON;
}

/** The matches of a 409 DUPLICATE_NAME, or null for any other error. */
export function duplicateMatches(error: unknown): DuplicateConflictDetails['matches'] | null {
  const details = conflictDetails(error);
  if (details?.reason !== DUPLICATE_NAME_REASON || !Array.isArray(details.matches)) return null;
  return details.matches as DuplicateConflictDetails['matches'];
}

/** The field named by a 409 saying a unique value is already on another artist, or null. */
export function uniqueConflictField(error: unknown): UniqueFieldConflictDetails['field'] | null {
  const field = conflictDetails(error)?.field;
  return field === 'slug' || field === 'spotifyId' || field === 'musicbrainzId' ? field : null;
}
