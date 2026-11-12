import styles from './FieldSourceBadge.module.css';

interface FieldSourceBadgeProps {
  /** Display name of the field, used to label the checkbox. */
  label: string;
  /** From the artist's `lockedFields` only. Never derive this from primarySource or confidence. */
  locked: boolean;
  /** The field's provenance value, shown for a field a source owns. It is ignored when `locked`. */
  source?: string;
  /** Present on edit forms: offers "Hand back to sync" for a locked field. */
  onHandBackChange?: (checked: boolean) => void;
  handBack?: boolean;
  /** True while the field has an edit of its own: a field can't be both changed and handed back. */
  handBackDisabled?: boolean;
}

/** Who owns an artist field: "Admin-owned" (a refresh won't touch it), or the source that wrote it. */
export function FieldSourceBadge({
  label,
  locked,
  source,
  onHandBackChange,
  handBack = false,
  handBackDisabled = false,
}: FieldSourceBadgeProps) {
  if (locked) {
    return (
      <span className={styles.wrapper}>
        <span className={styles.adminOwned}>Admin-owned</span>
        {onHandBackChange && (
          <label className={styles.handBack}>
            <input
              type="checkbox"
              aria-label={`Hand back to sync: ${label}`}
              checked={handBack && !handBackDisabled}
              disabled={handBackDisabled}
              onChange={(event) => onHandBackChange(event.target.checked)}
            />
            Hand back to sync
          </label>
        )}
      </span>
    );
  }
  // 'ADMIN' here would be a field provenance the server did not report as locked; don't show it.
  if (source && source !== 'ADMIN') {
    return (
      <span className={styles.wrapper}>
        <span className={styles.source}>{source}</span>
      </span>
    );
  }
  return null;
}
