import { useState } from 'react';
import type { ReportResolution } from '@the-drop/types';
import { noteProblem, NOTE_MAX_LENGTH } from '../../hooks/admin/useAdminReports';
import { RESOLUTION_CHOICE_LABELS } from '../../utils/report-labels';
import { ConfirmDialog } from './ConfirmDialog';
import styles from './ReportActionDialog.module.css';

interface ReportActionDialogProps {
  title: string;
  message: string;
  confirmLabel: string;
  tone?: 'danger' | 'primary';
  /** When given, the admin picks the resolution from these; otherwise the caller has fixed it. */
  resolutionChoices?: readonly ReportResolution[];
  isSubmitting: boolean;
  /** Server or client message from the last attempt; the typed note stays in place. */
  errorMessage?: string | null;
  onSubmit: (input: { note: string | undefined; resolution: ReportResolution | undefined }) => void;
  onCancel: () => void;
}

/** Confirmation with an optional note (and resolution choice) for closing reports. The note is stored
 * with the report and is admin-only: reporters never see it. */
export function ReportActionDialog({
  title,
  message,
  confirmLabel,
  tone = 'primary',
  resolutionChoices,
  isSubmitting,
  errorMessage,
  onSubmit,
  onCancel,
}: ReportActionDialogProps) {
  const [note, setNote] = useState('');
  const [resolution, setResolution] = useState<ReportResolution | undefined>(
    resolutionChoices?.[0],
  );
  // Derived on every render, so a stale server error can never hide a current client problem.
  const problem = noteProblem(note);
  const length = note.trim().length;
  // The counter is always there; the problem and the server error join the description when shown.
  const describedBy = [
    'report-action-note-counter',
    problem ? 'report-action-note-problem' : null,
    errorMessage ? 'report-action-error' : null,
  ]
    .filter(Boolean)
    .join(' ');

  function submit() {
    if (isSubmitting || problem !== null) return;
    onSubmit({ note: note.trim() || undefined, resolution });
  }

  return (
    <ConfirmDialog
      title={title}
      message={message}
      confirmLabel={confirmLabel}
      tone={tone}
      isConfirming={isSubmitting}
      confirmDisabled={problem !== null}
      onConfirm={submit}
      onCancel={onCancel}
    >
      {resolutionChoices && (
        <div className={styles.field}>
          <label className={styles.label} htmlFor="report-action-resolution">
            Resolution
          </label>
          <select
            id="report-action-resolution"
            className={styles.select}
            value={resolution}
            disabled={isSubmitting}
            onChange={(event) => setResolution(event.target.value as ReportResolution)}
          >
            {resolutionChoices.map((choice) => (
              <option key={choice} value={choice}>
                {RESOLUTION_CHOICE_LABELS[choice]}
              </option>
            ))}
          </select>
        </div>
      )}
      <label className={styles.label} htmlFor="report-action-note">
        Note (admin only, optional)
      </label>
      <textarea
        id="report-action-note"
        className={styles.textarea}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        disabled={isSubmitting}
        aria-describedby={describedBy}
        aria-invalid={problem !== null}
      />
      <p
        id="report-action-note-counter"
        className={`${styles.counter} ${problem ? styles.counterOver : ''}`}
      >
        {length}/{NOTE_MAX_LENGTH}
      </p>
      {problem && (
        <p id="report-action-note-problem" className={styles.error} role="alert">
          {problem}
        </p>
      )}
      {errorMessage && (
        <p id="report-action-error" className={styles.error} role="alert">
          {errorMessage}
        </p>
      )}
    </ConfirmDialog>
  );
}
