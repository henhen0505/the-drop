import { useState } from 'react';
import { ConfirmDialog } from './ConfirmDialog';
import styles from './RoleChangeDialog.module.css';

// Same limit as promoter-application-review.validation.ts: trimmed, optional, at most 2000.
export const REVIEW_NOTES_MAX_LENGTH = 2000;

interface PromoterReviewDialogProps {
  organizationName: string;
  decision: 'APPROVED' | 'REJECTED';
  isSubmitting: boolean;
  /** Server message from a failed attempt; the typed notes stay in place. */
  errorMessage?: string;
  /** Called with the trimmed notes, or undefined when the field is blank. */
  onSubmit: (reviewNotes: string | undefined) => void;
  onCancel: () => void;
}

/** Approve/reject confirmation. The notes are shown to the applicant, and the label says so. */
export function PromoterReviewDialog({
  organizationName,
  decision,
  isSubmitting,
  errorMessage,
  onSubmit,
  onCancel,
}: PromoterReviewDialogProps) {
  const [notes, setNotes] = useState('');
  const trimmedLength = notes.trim().length;
  const tooLong = trimmedLength > REVIEW_NOTES_MAX_LENGTH;
  const approving = decision === 'APPROVED';

  function submit() {
    if (isSubmitting || tooLong) return;
    onSubmit(notes.trim() || undefined);
  }

  return (
    <ConfirmDialog
      title={approving ? 'Approve application' : 'Reject application'}
      message={`${approving ? 'Approve' : 'Reject'} the promoter application from ${organizationName}.`}
      confirmLabel={approving ? 'Approve' : 'Reject'}
      isConfirming={isSubmitting}
      tone={approving ? 'primary' : 'danger'}
      confirmDisabled={tooLong}
      onConfirm={submit}
      onCancel={onCancel}
    >
      <label className={styles.label} htmlFor="promoter-review-notes">
        Visible to the applicant
      </label>
      <textarea
        id="promoter-review-notes"
        className={styles.textarea}
        value={notes}
        onChange={(event) => setNotes(event.target.value)}
        disabled={isSubmitting}
      />
      <p className={`${styles.counter} ${tooLong ? styles.counterOver : ''}`}>
        {trimmedLength}/{REVIEW_NOTES_MAX_LENGTH}
      </p>
      {errorMessage && (
        <p className={styles.error} role="alert">
          {errorMessage}
        </p>
      )}
    </ConfirmDialog>
  );
}
