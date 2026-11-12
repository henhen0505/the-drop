import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import type { AdminPromoterApplicationView, PromoterApplicationStatus } from '@the-drop/types';
import { PromoterReviewDialog } from '../../components/admin/PromoterReviewDialog';
import { StatusBadge } from '../../components/admin/StatusBadge';
import { EmptyState } from '../../components/ui/EmptyState';
import { ExternalLink } from '../../components/ui/ExternalLink';
import { LoadingSpinner } from '../../components/ui/LoadingSpinner';
import {
  useAdminPromoterApplications,
  useReviewPromoterApplication,
} from '../../hooks/admin/useAdminPromoterApplications';
import { useInfiniteScroll } from '../../hooks/useInfiniteScroll';
import { ApiRequestError } from '../../services/api';
import styles from './AdminPromoterApplications.module.css';

// Keyed by the type union so a new status fails typecheck here; the tab order is the key order.
const TAB_LABELS: Record<PromoterApplicationStatus, string> = {
  PENDING: 'Pending',
  APPROVED: 'Approved',
  REJECTED: 'Rejected',
};
const STATUS_TABS = Object.keys(TAB_LABELS) as PromoterApplicationStatus[];

interface ReviewTarget {
  application: AdminPromoterApplicationView;
  decision: 'APPROVED' | 'REJECTED';
}

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(value));
}

export default function AdminPromoterApplications() {
  const [status, setStatus] = useState<PromoterApplicationStatus>('PENDING');
  const [target, setTarget] = useState<ReviewTarget | null>(null);
  // isPending only renders a tick after mutate(); this blocks a second click in that gap.
  // It is cleared by the call's own settlement, so a fast error response can't leave it stuck.
  const inFlight = useRef(false);

  const { data, isLoading, isError, fetchNextPage, hasNextPage, isFetchingNextPage } =
    useAdminPromoterApplications({ status });
  const { mutate: review, isPending, error, reset } = useReviewPromoterApplication();
  const { sentinelRef } = useInfiniteScroll({
    fetchNextPage,
    hasNextPage: hasNextPage ?? false,
    isFetchingNextPage,
  });

  const applications = data?.pages.flatMap((page) => page.data) ?? [];

  const errorMessage = error
    ? error instanceof ApiRequestError
      ? error.message
      : 'Review failed. Try again.'
    : undefined;

  function openDialog(
    application: AdminPromoterApplicationView,
    decision: ReviewTarget['decision'],
  ) {
    if (isPending || inFlight.current) return;
    reset();
    setTarget({ application, decision });
  }

  function closeDialog() {
    if (isPending || inFlight.current) return;
    setTarget(null);
  }

  function submitReview(reviewNotes: string | undefined) {
    if (isPending || inFlight.current || !target) return;
    inFlight.current = true;
    review(
      {
        id: target.application.id,
        body:
          reviewNotes === undefined
            ? { status: target.decision }
            : { status: target.decision, reviewNotes },
      },
      {
        onSuccess: () => setTarget(null),
        onSettled: () => {
          inFlight.current = false;
        },
      },
    );
  }

  return (
    <div className={styles.page}>
      <h1 className={styles.title}>Promoter Applications</h1>

      <div className={styles.tabs}>
        {STATUS_TABS.map((tab) => (
          <button
            key={tab}
            type="button"
            className={tab === status ? styles.tabActive : styles.tab}
            onClick={() => setStatus(tab)}
          >
            {TAB_LABELS[tab]}
          </button>
        ))}
      </div>

      {isLoading ? (
        <LoadingSpinner />
      ) : isError ? (
        <EmptyState title="Couldn't load applications" description="Please try again later." />
      ) : applications.length === 0 ? (
        <EmptyState title="No applications" description="Nothing in this queue right now." />
      ) : (
        <>
          <ul className={styles.list}>
            {applications.map((application) => (
              <li key={application.id} className={styles.card}>
                <div className={styles.cardHeader}>
                  <span className={styles.orgName}>{application.organizationName}</span>
                  <StatusBadge status={application.status} variant="submission" />
                </div>
                <p className={styles.meta}>
                  Applicant:{' '}
                  <Link to={`/admin/users/${application.applicant.id}`} className={styles.link}>
                    {application.applicant.displayName}
                  </Link>{' '}
                  ({application.applicant.email}){' '}
                  <StatusBadge status={application.applicant.role} variant="role" />
                </p>
                <p className={styles.meta}>
                  Joined {formatDate(application.applicant.createdAt)}. Submissions:{' '}
                  {application.applicant.submissions.approved} approved,{' '}
                  {application.applicant.submissions.rejected} rejected
                </p>
                {application.websiteUrl && (
                  <p className={styles.meta}>
                    Website: <ExternalLink url={application.websiteUrl} className={styles.link} />
                  </p>
                )}
                {application.socialUrl && (
                  <p className={styles.meta}>
                    Social: <ExternalLink url={application.socialUrl} className={styles.link} />
                  </p>
                )}
                {application.message && <p className={styles.message}>{application.message}</p>}
                <p className={styles.meta}>Applied {formatDate(application.createdAt)}</p>
                {application.status !== 'PENDING' && (
                  <div className={styles.reviewed}>
                    <p className={styles.meta}>
                      Reviewed
                      {application.reviewedAt
                        ? ` ${formatDate(application.reviewedAt)}`
                        : ''} by{' '}
                      {application.reviewedBy
                        ? application.reviewedBy.displayName
                        : 'unknown admin'}
                    </p>
                    {application.reviewNotes && (
                      <p className={styles.message}>Notes: {application.reviewNotes}</p>
                    )}
                  </div>
                )}
                {application.status === 'PENDING' && (
                  <div className={styles.actions}>
                    <button
                      type="button"
                      className={styles.approveButton}
                      disabled={isPending}
                      onClick={() => openDialog(application, 'APPROVED')}
                    >
                      Approve
                    </button>
                    <button
                      type="button"
                      className={styles.rejectButton}
                      disabled={isPending}
                      onClick={() => openDialog(application, 'REJECTED')}
                    >
                      Reject
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
          {hasNextPage && <div ref={sentinelRef} className={styles.sentinel} />}
          {isFetchingNextPage && <LoadingSpinner size="sm" />}
        </>
      )}

      {target && (
        <PromoterReviewDialog
          organizationName={target.application.organizationName}
          decision={target.decision}
          isSubmitting={isPending}
          errorMessage={errorMessage}
          onSubmit={submitReview}
          onCancel={closeDialog}
        />
      )}
    </div>
  );
}
