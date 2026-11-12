import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type {
  AdminArtistListItem,
  ArtistReferencedConflictDetails,
  ConfidenceLevel,
} from '@the-drop/types';
import { ConfirmDialog } from '../../components/admin/ConfirmDialog';
import { lockableFieldLabel } from '../../components/admin/lockable-artist-fields';
import { StatusBadge } from '../../components/admin/StatusBadge';
import { EmptyState } from '../../components/ui/EmptyState';
import { LoadingSpinner } from '../../components/ui/LoadingSpinner';
import { useAdminArtists, useDeleteArtist } from '../../hooks/admin/useAdminArtists';
import { useDebounce } from '../../hooks/useDebounce';
import { useInfiniteScroll } from '../../hooks/useInfiniteScroll';
import { ApiRequestError, isRetryableConflict } from '../../services/api';
import styles from './AdminArtists.module.css';

const DEBOUNCE_MS = 300;

// A local runtime list: @the-drop/types is a CommonJS build and a runtime import from it breaks `vite build`.
// Keyed by the type union so a new level fails typecheck here; the option order is the key order.
const CONFIDENCE_OPTIONS: Record<ConfidenceLevel, true> = {
  UNVERIFIED: true,
  COMMUNITY: true,
  TRUSTED_SOURCE: true,
  OFFICIAL: true,
  ADMIN_VERIFIED: true,
};
const CONFIDENCE_LEVELS = Object.keys(CONFIDENCE_OPTIONS) as ConfidenceLevel[];

type SpotifyFilter = '' | 'true' | 'false';

function referencedDetails(error: unknown): ArtistReferencedConflictDetails | null {
  if (!(error instanceof ApiRequestError) || error.status !== 409) return null;
  const details = error.details as Partial<ArtistReferencedConflictDetails> | undefined;
  return typeof details?.eventCount === 'number' && typeof details.followerCount === 'number'
    ? { eventCount: details.eventCount, followerCount: details.followerCount }
    : null;
}

function deleteErrorMessage(error: unknown): string {
  const referenced = referencedDetails(error);
  if (referenced) {
    return `Can't delete: referenced by ${referenced.eventCount} ${referenced.eventCount === 1 ? 'event' : 'events'} / ${referenced.followerCount} ${referenced.followerCount === 1 ? 'follower' : 'followers'}.`;
  }
  if (isRetryableConflict(error)) {
    return 'Another change to the catalog is in progress. Try the delete again.';
  }
  return error instanceof ApiRequestError ? error.message : 'Failed to delete artist.';
}

export default function AdminArtists() {
  const [q, setQ] = useState('');
  const [confidence, setConfidence] = useState<ConfidenceLevel | ''>('');
  const [hasSpotify, setHasSpotify] = useState<SpotifyFilter>('');
  const debouncedQ = useDebounce(q, DEBOUNCE_MS);

  const [deleting, setDeleting] = useState<AdminArtistListItem | null>(null);
  // isPending only renders a tick after mutate(); this blocks a second confirm, and a Cancel in the same
  // tick as Confirm, in that gap. It is cleared by the call's own settlement, so a fast error can't stick it.
  const inFlight = useRef(false);

  const { data, isLoading, isError, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useAdminArtists({
      q: debouncedQ,
      confidence: confidence || undefined,
      hasSpotify: hasSpotify === '' ? undefined : hasSpotify === 'true',
    });
  const {
    mutate: deleteArtist,
    isPending: isDeleting,
    error: deleteError,
    reset,
  } = useDeleteArtist();
  const { sentinelRef } = useInfiniteScroll({
    fetchNextPage,
    hasNextPage: hasNextPage ?? false,
    isFetchingNextPage,
  });

  const artists = data?.pages.flatMap((page) => page.data) ?? [];

  function openDelete(artist: AdminArtistListItem) {
    if (isDeleting || inFlight.current) return;
    reset();
    setDeleting(artist);
  }

  function closeDialog() {
    if (isDeleting || inFlight.current) return;
    setDeleting(null);
  }

  function confirmDelete() {
    if (!deleting || isDeleting || inFlight.current) return;
    inFlight.current = true;
    deleteArtist(deleting.id, {
      // Close on success and on failure: the error shows in the page banner, not behind the dialog.
      onSuccess: () => setDeleting(null),
      onError: () => setDeleting(null),
      onSettled: () => {
        inFlight.current = false;
      },
    });
  }

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <h1 className={styles.title}>Artists</h1>
        <Link to="/admin/artists/new" className={styles.createButton}>
          Create Artist
        </Link>
      </div>

      <div className={styles.filters}>
        <input
          type="text"
          className={styles.searchInput}
          placeholder="Search by name"
          aria-label="Search by name"
          value={q}
          onChange={(event) => setQ(event.target.value)}
        />
        <select
          className={styles.select}
          aria-label="Confidence"
          value={confidence}
          onChange={(event) => setConfidence(event.target.value as ConfidenceLevel | '')}
        >
          <option value="">All confidence levels</option>
          {CONFIDENCE_LEVELS.map((level) => (
            <option key={level} value={level}>
              {level}
            </option>
          ))}
        </select>
        <select
          className={styles.select}
          aria-label="Spotify"
          value={hasSpotify}
          onChange={(event) => setHasSpotify(event.target.value as SpotifyFilter)}
        >
          <option value="">Spotify: any</option>
          <option value="true">Linked to Spotify</option>
          <option value="false">Not linked</option>
        </select>
      </div>

      {deleteError && (
        <p className={styles.error} role="alert">
          {deleteErrorMessage(deleteError)}
        </p>
      )}

      {isLoading ? (
        <LoadingSpinner />
      ) : isError ? (
        <EmptyState title="Couldn't load artists" description="Please try again later." />
      ) : artists.length === 0 ? (
        <EmptyState title="No artists found" description="Try widening your filters." />
      ) : (
        <>
          <div className={styles.tableScroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Spotify</th>
                  <th>Primary Source</th>
                  <th>Confidence</th>
                  <th>Admin-owned</th>
                  <th>Followers</th>
                  <th>Events</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {artists.map((artist) => (
                  <tr key={artist.id}>
                    <td>
                      <Link to={`/admin/artists/${artist.id}/edit`} className={styles.nameLink}>
                        {artist.name}
                      </Link>
                    </td>
                    <td>{artist.spotifyId ? 'Linked' : '-'}</td>
                    <td>
                      <StatusBadge status={artist.primarySource} variant="source" />
                    </td>
                    <td>
                      <StatusBadge status={artist.confidence} variant="confidence" />
                    </td>
                    <td>
                      {artist.lockedFields.length > 0
                        ? artist.lockedFields.map(lockableFieldLabel).join(', ')
                        : '-'}
                    </td>
                    <td>{artist.followerCount}</td>
                    <td>{artist.eventCount}</td>
                    <td className={styles.actionsCell}>
                      <Link to={`/admin/artists/${artist.id}/edit`} className={styles.actionLink}>
                        Edit
                      </Link>
                      <button
                        type="button"
                        className={styles.deleteLink}
                        onClick={() => openDelete(artist)}
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {hasNextPage && <div ref={sentinelRef} className={styles.sentinel} />}
          {isFetchingNextPage && <LoadingSpinner size="sm" />}
        </>
      )}

      {deleting && (
        <ConfirmDialog
          title="Delete artist"
          message={`Delete "${deleting.name}"? This can't be undone. An artist that events or followers still point at can't be deleted.`}
          confirmLabel="Delete"
          isConfirming={isDeleting}
          onConfirm={confirmDelete}
          onCancel={closeDialog}
        />
      )}
    </div>
  );
}
