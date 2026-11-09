import { useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { RoleChangeDialog } from '../../components/admin/RoleChangeDialog';
import { StatusBadge } from '../../components/admin/StatusBadge';
import { EmptyState } from '../../components/ui/EmptyState';
import { LoadingSpinner } from '../../components/ui/LoadingSpinner';
import { useAdminUser, useSetUserRole } from '../../hooks/admin/useAdminUsers';
import { useAuth } from '../../hooks/useAuth';
import { ApiRequestError } from '../../services/api';
import styles from './AdminUserDetail.module.css';

function formatDate(value: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(new Date(value));
}

export default function AdminUserDetail() {
  const { id } = useParams<{ id: string }>();
  const { user: signedInUser } = useAuth();
  const { data: user, isLoading, isError, error } = useAdminUser(id);

  // The fetched user's id is canonical lowercase; the URL param may be spelled differently.
  const targetId = user?.id ?? id ?? '';
  const { mutate: setRole, isPending, error: roleError, reset } = useSetUserRole(targetId);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // isPending only renders a tick after mutate(); this blocks a second click in that gap.
  // It is cleared by the call's own settlement, so a fast error response can't leave it stuck.
  const inFlight = useRef(false);

  if (isLoading) return <LoadingSpinner />;

  if (isError || !user) {
    const notFound = error instanceof ApiRequestError && error.status === 404;
    return (
      <div className={styles.page}>
        <Link to="/admin/users" className={styles.backLink}>
          Back to users
        </Link>
        <EmptyState
          title={notFound ? 'User not found' : "Couldn't load user"}
          description={notFound ? 'No user has this id.' : 'Please try again later.'}
        />
      </div>
    );
  }

  // Cosmetic only: the server enforces both rules. Fails closed: with no known signed-in
  // user the button is hidden.
  const isSelf = !signedInUser || signedInUser.id === user.id;
  const canChangeRole = !isSelf && (user.role === 'USER' || user.role === 'PROMOTER');
  const nextRole = user.role === 'USER' ? 'PROMOTER' : 'USER';

  const roleErrorMessage = roleError
    ? roleError instanceof ApiRequestError
      ? roleError.message
      : 'Failed to change role.'
    : undefined;

  function openDialog() {
    reset();
    setNotice(null);
    setDialogOpen(true);
  }

  function closeDialog() {
    if (isPending || inFlight.current) return;
    setDialogOpen(false);
  }

  function submitRole(reason: string | undefined) {
    if (isPending || inFlight.current || !user) return;
    inFlight.current = true;
    const previousChangedAt = user.roleChangedAt;
    setRole(reason === undefined ? { role: nextRole } : { role: nextRole, reason }, {
      onSuccess: (updated) => {
        setDialogOpen(false);
        // The API has no changed flag; an unchanged roleChangedAt means nothing was written.
        setNotice(
          updated.roleChangedAt === previousChangedAt
            ? `Role is already ${updated.role}; nothing changed.`
            : `Role changed to ${updated.role}.`,
        );
      },
      onSettled: () => {
        inFlight.current = false;
      },
    });
  }

  return (
    <div className={styles.page}>
      <Link to="/admin/users" className={styles.backLink}>
        Back to users
      </Link>

      <section className={styles.section}>
        <div className={styles.summaryHeader}>
          {user.avatarUrl ? (
            <img
              className={styles.avatar}
              src={user.avatarUrl}
              alt=""
              referrerPolicy="no-referrer"
            />
          ) : (
            <div className={styles.avatarPlaceholder} aria-hidden="true" />
          )}
          <div>
            <h1 className={styles.title}>{user.displayName}</h1>
            <p className={styles.muted}>{user.email}</p>
          </div>
          <StatusBadge status={user.role} variant="role" />
          {canChangeRole && (
            <button type="button" className={styles.roleButton} onClick={openDialog}>
              {user.role === 'USER' ? 'Make promoter' : 'Remove promoter'}
            </button>
          )}
        </div>
        {notice && (
          <p className={styles.notice} role="status">
            {notice}
          </p>
        )}
        <dl className={styles.facts}>
          <dt>Email verified</dt>
          <dd>{user.emailVerified ? 'Yes' : 'No'}</dd>
          <dt>Joined</dt>
          <dd>{formatDate(user.createdAt)}</dd>
          <dt>Role changed</dt>
          <dd>{user.roleChangedAt ? formatDate(user.roleChangedAt) : '-'}</dd>
        </dl>
      </section>

      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>Sign-in methods</h2>
        <p>
          {[user.authMethods.password && 'Password', user.authMethods.google && 'Google']
            .filter(Boolean)
            .join(', ') || 'None'}
        </p>
      </section>

      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>Submissions</h2>
        <dl className={styles.facts}>
          <dt>Pending</dt>
          <dd>{user.submissions.pending}</dd>
          <dt>Approved</dt>
          <dd>{user.submissions.approved}</dd>
          <dt>Rejected</dt>
          <dd>{user.submissions.rejected}</dd>
          <dt>Merged</dt>
          <dd>{user.submissions.merged}</dd>
        </dl>
      </section>

      {user.promoterVetting && (
        <section className={styles.section}>
          <h2 className={styles.sectionTitle}>Vetting progress</h2>
          <p>
            {user.promoterVetting.approvedSincePromotion} of {user.promoterVetting.threshold}{' '}
            approved submissions since promotion
            {user.promoterVetting.vetted ? ' (vetted)' : ' (not yet vetted)'}
          </p>
        </section>
      )}

      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>Role history</h2>
        {user.roleHistory.length === 0 ? (
          <p className={styles.muted}>No role changes recorded.</p>
        ) : (
          <ul className={styles.history}>
            {user.roleHistory.map((entry, index) => (
              <li key={`${entry.changedAt}-${index}`} className={styles.historyItem}>
                <div>
                  <strong>{entry.from}</strong> to <strong>{entry.to}</strong>
                  <span className={styles.muted}>
                    {' '}
                    by {entry.changedBy ? entry.changedBy.displayName : 'unknown admin'} on{' '}
                    {formatDate(entry.changedAt)}
                  </span>
                </div>
                {entry.reason && <p className={styles.reason}>{entry.reason}</p>}
              </li>
            ))}
          </ul>
        )}
      </section>

      {dialogOpen && canChangeRole && (
        <RoleChangeDialog
          displayName={user.displayName}
          fromRole={user.role}
          toRole={nextRole}
          isSubmitting={isPending}
          errorMessage={roleErrorMessage}
          tone={user.role === 'USER' ? 'primary' : 'danger'}
          onSubmit={submitRole}
          onCancel={closeDialog}
        />
      )}
    </div>
  );
}
