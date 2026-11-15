import { Link } from 'react-router-dom';
import { EmptyState } from '../components/ui/EmptyState';
import { LoadingSpinner } from '../components/ui/LoadingSpinner';
import { useMyReports } from '../hooks/useReports';
import {
  REPORT_REASON_LABELS,
  describeReportOutcome,
  formatReportDate,
} from '../utils/report-labels';
import styles from './MyReports.module.css';

export default function MyReports() {
  const { data, isLoading, isError, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useMyReports();
  const reports = data?.pages.flatMap((page) => page.data) ?? [];

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>My reports</h1>

      {isLoading ? (
        <LoadingSpinner />
      ) : isError ? (
        <EmptyState title="Couldn't load your reports" description="Please try again later." />
      ) : reports.length === 0 ? (
        <EmptyState
          title="No reports yet"
          description="Use “Report listing” on an event page to flag a wrong or suspicious listing."
        />
      ) : (
        <>
          <ul className={styles.list}>
            {reports.map((report) => (
              <li key={report.id} className={styles.item}>
                <h2 className={styles.eventTitle}>
                  {/* slug is null once the event is unpublished: the link would 404. */}
                  {report.event.slug !== null ? (
                    <Link to={`/events/${report.event.slug}`} className={styles.link}>
                      {report.event.title}
                    </Link>
                  ) : (
                    report.event.title
                  )}
                </h2>
                <p className={styles.meta}>
                  {REPORT_REASON_LABELS[report.reason]} · Sent {formatReportDate(report.createdAt)}
                </p>
                <p className={styles.outcome}>
                  {describeReportOutcome(report.status, report.resolution)}
                  {report.reviewedAt && ` (${formatReportDate(report.reviewedAt)})`}
                </p>
                {report.details && <p className={styles.details}>{report.details}</p>}
              </li>
            ))}
          </ul>
          {hasNextPage && (
            <button
              type="button"
              className={styles.loadMore}
              onClick={() => void fetchNextPage()}
              disabled={isFetchingNextPage}
            >
              {isFetchingNextPage ? 'Loading...' : 'Load more'}
            </button>
          )}
        </>
      )}
    </div>
  );
}
