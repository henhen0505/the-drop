import { useState } from 'react';
import { ConfirmDialog } from './ConfirmDialog';
import styles from './RoleChangeDialog.module.css';

// Same limit as admin-user.validation.ts: reason is trimmed, optional, at most 500 characters.
export const REASON_MAX_LENGTH = 500;

interface RoleChangeDialogProps {
  displayName: string;
  fromRole: string;
  toRole: string;
  isSubmitting: boolean;
  tone?: 'danger' | 'primary';
  /** Server message from a failed attempt; the typed reason stays in place. */
  errorMessage?: string;
  /** Called with the trimmed reason, or undefined when the field is blank. */
  onSubmit: (reason: string | undefined) => void;
  onCancel: () => void;
}

/** Role-change confirmation: shows the from/to roles and collects an optional reason. */
export function RoleChangeDialog({
  displayName,
  fromRole,
  toRole,
  isSubmitting,
  tone,
  errorMessage,
  onSubmit,
  onCancel,
}: RoleChangeDialogProps) {
  const [reason, setReason] = useState('');
  const trimmedLength = reason.trim().length;
  const tooLong = trimmedLength > REASON_MAX_LENGTH;

  function submit() {
    if (isSubmitting || tooLong) return;
    onSubmit(reason.trim() || undefined);
  }

  return (
    <ConfirmDialog
      title="Change role"
      message={`Change the role of ${displayName}.`}
      confirmLabel="Change role"
      isConfirming={isSubmitting}
      tone={tone}
      confirmDisabled={tooLong}
      onConfirm={submit}
      onCancel={onCancel}
    >
      <p className={styles.change}>
        Role: <strong>{fromRole}</strong> to <strong>{toRole}</strong>
      </p>
      <label className={styles.label} htmlFor="role-change-reason">
        Reason (optional)
      </label>
      <textarea
        id="role-change-reason"
        className={styles.textarea}
        value={reason}
        onChange={(event) => setReason(event.target.value)}
        disabled={isSubmitting}
      />
      <p className={`${styles.counter} ${tooLong ? styles.counterOver : ''}`}>
        {trimmedLength}/{REASON_MAX_LENGTH}
      </p>
      {errorMessage && (
        <p className={styles.error} role="alert">
          {errorMessage}
        </p>
      )}
    </ConfirmDialog>
  );
}
