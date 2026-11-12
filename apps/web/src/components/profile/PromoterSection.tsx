import { Link } from 'react-router-dom';
import { usePromoterStatus } from '../../hooks/usePromoterStatus';
import { LoadingSpinner } from '../ui/LoadingSpinner';
import styles from './PromoterSection.module.css';

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(value));
}

/** Profile section: apply link, application status, reapply date, or vetting progress. */
export function PromoterSection() {
  const { data: status, isLoading, isError } = usePromoterStatus();

  if (isLoading) {
    return (
      <section className={styles.section}>
        <h2 className={styles.heading}>Promoter</h2>
        <LoadingSpinner />
      </section>
    );
  }
  if (isError || !status) {
    return (
      <section className={styles.section}>
        <h2 className={styles.heading}>Promoter</h2>
        <p className={styles.error}>Couldn&apos;t load your promoter status.</p>
      </section>
    );
  }
  // Admins neither apply nor get vetted.
  if (status.role === 'ADMIN') return null;

  const { application, vetting } = status;

  return (
    <section className={styles.section}>
      <h2 className={styles.heading}>Promoter</h2>

      {status.role === 'PROMOTER' ? (
        <>
          <p>You&apos;re a promoter.</p>
          {vetting && (
            <div>
              <p>
                {vetting.approvedSincePromotion} of {vetting.threshold} approved submissions
                {vetting.vetted
                  ? '. Your events now publish without review.'
                  : ' before your events publish without review.'}
              </p>
              <progress
                className={styles.progress}
                max={vetting.threshold}
                value={Math.min(vetting.approvedSincePromotion, vetting.threshold)}
                aria-label="Vetting progress"
              />
            </div>
          )}
        </>
      ) : (
        <>
          {application?.status === 'PENDING' && (
            <p>
              Your application for <strong>{application.organizationName}</strong> is under review.
            </p>
          )}
          {application?.status === 'REJECTED' && (
            <div className={styles.rejected}>
              <p>
                Your application for <strong>{application.organizationName}</strong> wasn&apos;t
                approved.
              </p>
              {application.reviewNotes && (
                <p className={styles.notes}>Reviewer notes: {application.reviewNotes}</p>
              )}
              {status.reapplyAfter && (
                <p className={styles.muted}>
                  You can apply again after {formatDate(status.reapplyAfter)}.
                </p>
              )}
            </div>
          )}
          {!application && (
            <p className={styles.muted}>
              Promoters can post events that appear in listings. Apply to become one.
            </p>
          )}
          {status.canApply && (
            <Link to="/promoter/apply" className={styles.applyLink}>
              {application?.status === 'REJECTED' ? 'Apply again' : 'Become a promoter'}
            </Link>
          )}
        </>
      )}
    </section>
  );
}
