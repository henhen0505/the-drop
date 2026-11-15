import { useEffect, useRef, type ReactNode } from 'react';
import styles from './ConfirmDialog.module.css';

interface ConfirmDialogProps {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  isConfirming?: boolean;
  /** Disables the confirm button without showing the in-flight label. */
  confirmDisabled?: boolean;
  /** Confirm button color; danger for destructive actions. */
  tone?: 'danger' | 'primary';
  /** Extra content rendered between the message and the buttons. */
  children?: ReactNode;
  onConfirm: () => void;
  onCancel: () => void;
}

function isDisabled(element: HTMLElement): boolean {
  return element.matches(':disabled');
}

/** Confirmation modal for destructive or one-way admin actions. Opens with focus on Cancel and hands
 * focus back to the trigger when it closes. */
export function ConfirmDialog({
  title,
  message,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  isConfirming = false,
  confirmDisabled = false,
  tone = 'danger',
  children,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  // Cancel is the safe default: Enter on a danger dialog must not confirm, and focus must not stay behind it.
  useEffect(() => {
    const trigger = document.activeElement;
    cancelRef.current?.focus();
    return () => {
      if (trigger instanceof HTMLElement && trigger.isConnected && !isDisabled(trigger)) {
        trigger.focus();
      }
    };
  }, []);

  return (
    <div className={styles.overlay} role="presentation" onClick={onCancel}>
      <div
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        onClick={(event) => event.stopPropagation()}
      >
        <h3 id="confirm-dialog-title" className={styles.title}>
          {title}
        </h3>
        <p className={styles.message}>{message}</p>
        {children}
        <div className={styles.actions}>
          <button ref={cancelRef} type="button" className={styles.cancelButton} onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={`${styles.confirmButton} ${tone === 'primary' ? styles.confirmPrimary : ''}`}
            onClick={onConfirm}
            disabled={isConfirming || confirmDisabled}
          >
            {isConfirming ? 'Working...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
