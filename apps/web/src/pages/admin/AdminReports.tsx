import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import type { ReportReason } from '@the-drop/types';
import { StatusBadge } from '../../components/admin/StatusBadge';
import { EmptyState } from '../../components/ui/EmptyState';
import { LoadingSpinner } from '../../components/ui/LoadingSpinner';
import { ADMIN_REPORTS_KEY, queueEvents, useReportQueue } from '../../hooks/admin/useAdminReports';
import { useInfiniteScroll } from '../../hooks/useInfiniteScroll';
import { REPORT_REASON_LABELS, REPORT_REASON_OPTIONS } from '../../utils/report-labels';
import styles from './AdminReports.module.css';

function formatDateTime(value: string): string {
  const date = new Date(value); // display copy only
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(date);
}

/** The queue: events with open reports, oldest first. Titles and names are user-controlled: text only. */
export default function AdminReports() {
  const [reason, setReason] = useState<ReportReason | ''>('');
  const [severeOnly, setSevereOnly] = useState(false);
  const queryClient = useQueryClient();

  const { data, isLoading, isError, fetchNextPage, hasNextPage, isFetchingNextPage, isFetching } =
    useReportQueue({ reason, severe: severeOnly });
  const { sentinelRef } = useInfiniteScroll({
    fetchNextPage,
    hasNextPage: hasNextPage ?? false,
    isFetchingNextPage,
  });

  // The keyset is over an aggregate that moves, so an event can repeat across pages.
  const items = queueEvents(data?.pages);

  function reload() {
    // Reset, not refetch: a refetch re-requests every loaded page with its old cursor, so pages fetched
    // at different moments are stitched together and an event can repeat or be skipped. Reset starts clean.
    void queryClient.resetQueries({ queryKey: [...ADMIN_REPORTS_KEY, 'queue'] });
  }

  return (
    <div className={styles.page}>
      <div className={styles.header}>
        <h1 className={styles.title}>Reports</h1>
        <button
          type="button"
          className={styles.reloadButton}
          onClick={reload}
          disabled={isFetching}
        >
          Reload queue
        </button>
      </div>
      <p className={styles.help}>
        Events with open reports, oldest first. The list can lag behind new reports and can miss an
        event until it is reloaded.
      </p>

      <div className={styles.filters}>
        <label className={styles.filter}>
          Reason
          <select
            className={styles.select}
            value={reason}
            onChange={(event) => setReason(event.target.value as ReportReason | '')}
          >
            <option value="">All reasons</option>
            {REPORT_REASON_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className={styles.filter}>
          <input
            type="checkbox"
            checked={severeOnly}
            onChange={(event) => setSevereOnly(event.target.checked)}
          />
          Severe only (spam, scam, inappropriate)
        </label>
      </div>

      {isLoading ? (
        <LoadingSpinner />
      ) : isError && items.length === 0 ? (
        <EmptyState title="Couldn't load reports" description="Please try again later." />
      ) : items.length === 0 ? (
        <EmptyState title="No open reports" description="Nothing in this queue right now." />
      ) : (
        <>
          <ul className={styles.list}>
            {items.map((item) => (
              <li key={item.event.id} className={styles.card}>
                <div className={styles.cardHeader}>
                  <Link to={`/admin/reports/${item.event.id}`} className={styles.eventLink}>
                    {item.event.title}
                  </Link>
                  <span className={styles.badges}>
                    {item.severe && <span className={styles.severe}>Severe</span>}
                    <StatusBadge status={item.event.status} variant="event" />
                  </span>
                </div>
                <p className={styles.meta}>
                  Starts {formatDateTime(item.event.startsAt)}
                  {item.event.venue ? ` at ${item.event.venue.name}, ${item.event.venue.city}` : ''}
                </p>
                <p className={styles.meta}>
                  {item.openCount} open {item.openCount === 1 ? 'report' : 'reports'} from{' '}
                  {item.distinctReporters} {item.distinctReporters === 1 ? 'reporter' : 'reporters'}
                  . Oldest {formatDateTime(item.oldestOpenAt)}, latest{' '}
                  {formatDateTime(item.latestOpenAt)}.
                </p>
                <ul className={styles.reasons}>
                  {(Object.entries(item.reasonCounts) as [ReportReason, number][]).map(
                    ([key, count]) => (
                      <li key={key} className={styles.reason}>
                        {REPORT_REASON_LABELS[key] ?? key}: {count}
                      </li>
                    ),
                  )}
                </ul>
                {item.submitters.length > 0 && (
                  <p className={styles.meta}>
                    Submitted by{' '}
                    {item.submitters.map((submitter, index) => (
                      <span key={submitter.id}>
                        {index > 0 && ', '}
                        <Link to={`/admin/users/${submitter.id}`} className={styles.link}>
                          {submitter.displayName}
                        </Link>
                      </span>
                    ))}
                  </p>
                )}
              </li>
            ))}
          </ul>
          {isError && <p className={styles.error}>Couldn&apos;t load more. Try again.</p>}
          {hasNextPage && <div ref={sentinelRef} className={styles.sentinel} />}
          {hasNextPage && (
            <button
              type="button"
              className={styles.reloadButton}
              disabled={isFetchingNextPage}
              onClick={() => void fetchNextPage()}
            >
              Load more
            </button>
          )}
          {isFetchingNextPage && <LoadingSpinner size="sm" />}
        </>
      )}
    </div>
  );
}
