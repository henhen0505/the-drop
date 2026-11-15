import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { AdminVenueListItem } from '@the-drop/types';
import { ConfirmDialog } from '../../components/admin/ConfirmDialog';
import { venueFieldLabel } from '../../components/admin/venue-fields';
import { EmptyState } from '../../components/ui/EmptyState';
import { LoadingSpinner } from '../../components/ui/LoadingSpinner';
import {
  useAdminVenues,
  useDeleteVenue,
  venueReferencedCounts,
  type MissingFilter,
} from '../../hooks/admin/useAdminVenues';
import { useDebounce } from '../../hooks/useDebounce';
import { useInfiniteScroll } from '../../hooks/useInfiniteScroll';
import { ApiRequestError, isRetryableConflict } from '../../services/api';
import styles from './AdminVenues.module.css';

const DEBOUNCE_MS = 300;

const plural = (count: number, word: string) => `${count} ${count === 1 ? word : `${word}s`}`;

function deleteErrorMessage(error: unknown): string {
  const referenced = venueReferencedCounts(error);
  if (referenced) {
    return `Can't delete: referenced by ${plural(referenced.eventCount, 'event')} / ${plural(referenced.submissionCount, 'submission')}. Move or remove those first.`;
  }
  if (isRetryableConflict(error)) {
    return 'Another change to the catalog is in progress. Try the delete again.';
  }
  return error instanceof ApiRequestError ? error.message : 'Failed to delete venue.';
}

export default function AdminVenues() {
  const [q, setQ] = useState('');
  const [city, setCity] = useState('');
  const [missing, setMissing] = useState<MissingFilter | ''>('');
  const debouncedQ = useDebounce(q, DEBOUNCE_MS);
  const debouncedCity = useDebounce(city, DEBOUNCE_MS);

  const [deleting, setDeleting] = useState<AdminVenueListItem | null>(null);
  // isPending only renders a tick after mutate(); this blocks a second confirm, and a Cancel in the same
  // tick as Confirm, in that gap. It is cleared by the call's own settlement, so a fast error can't stick it.
  const inFlight = useRef(false);

  const { data, isLoading, isError, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useAdminVenues({
      q: debouncedQ,
      city: debouncedCity,
      missing: missing || undefined,
    });
  const {
    mutate: deleteVenue,
    isPending: isDeleting,
    error: deleteError,
    reset,
  } = useDeleteVenue();
  const { sentinelRef } = useInfiniteScroll({
    fetchNextPage,
    hasNextPage: hasNextPage ?? false,
    isFetchingNextPage,
  });

  const venues = data?.pages.flatMap((page) => page.data) ?? [];

  function openDelete(venue: AdminVenueListItem) {
    if (isDeleting || inFlight.current) return;
    reset();
    setDeleting(venue);
  }

  function closeDialog() {
    if (isDeleting || inFlight.current) return;
    setDeleting(null);
  }

  function confirmDelete() {
    if (!deleting || isDeleting || inFlight.current) return;
    inFlight.current = true;
    deleteVenue(deleting.id, {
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
        <h1 className={styles.title}>Venues</h1>
        <Link to="/admin/venues/new" className={styles.createButton}>
          Create Venue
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
        <input
          type="text"
          className={styles.searchInput}
          placeholder="City"
          aria-label="City"
          value={city}
          onChange={(event) => setCity(event.target.value)}
        />
        <select
          className={styles.select}
          aria-label="Missing data"
          value={missing}
          onChange={(event) => setMissing(event.target.value as MissingFilter | '')}
        >
          <option value="">All venues</option>
          <option value="coordinates">Missing coordinates</option>
          <option value="timezone">Missing timezone</option>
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
        <EmptyState title="Couldn't load venues" description="Please try again later." />
      ) : venues.length === 0 ? (
        <EmptyState title="No venues found" description="Try widening your filters." />
      ) : (
        <>
          <div className={styles.tableScroll}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>City</th>
                  <th>Ticketmaster</th>
                  <th>Coordinates</th>
                  <th>Timezone</th>
                  <th>Admin-owned</th>
                  <th>Events</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {venues.map((venue) => (
                  <tr key={venue.id}>
                    <td>
                      <Link to={`/admin/venues/${venue.id}/edit`} className={styles.nameLink}>
                        {venue.name}
                      </Link>
                    </td>
                    <td>{venue.state ? `${venue.city}, ${venue.state}` : venue.city}</td>
                    <td>{venue.ticketmasterId ? 'Linked' : '-'}</td>
                    <td>
                      {venue.latitude !== null && venue.longitude !== null
                        ? `${venue.latitude}, ${venue.longitude}`
                        : 'Missing'}
                    </td>
                    <td>{venue.timezone ?? 'Missing'}</td>
                    <td>
                      {venue.lockedFields.length > 0
                        ? venue.lockedFields.map(venueFieldLabel).join(', ')
                        : '-'}
                    </td>
                    <td>{venue.eventCount}</td>
                    <td className={styles.actionsCell}>
                      <Link to={`/admin/venues/${venue.id}/edit`} className={styles.actionLink}>
                        Edit
                      </Link>
                      <button
                        type="button"
                        className={styles.deleteLink}
                        onClick={() => openDelete(venue)}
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
          title="Delete venue"
          message={`Delete "${deleting.name}"? This can't be undone. A venue that events or submissions still point at can't be deleted.`}
          confirmLabel="Delete"
          isConfirming={isDeleting}
          onConfirm={confirmDelete}
          onCancel={closeDialog}
        />
      )}
    </div>
  );
}
