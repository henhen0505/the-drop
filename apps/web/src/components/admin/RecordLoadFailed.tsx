import { ApiRequestError } from '../../services/api';
import { EmptyState } from '../ui/EmptyState';
import styles from './RecordLoadFailed.module.css';

interface RecordLoadFailedProps {
  /** The detail query's error. Null for a disabled query (non-UUID id). */
  error: unknown;
  notFoundTitle: string;
  loadErrorTitle: string;
  onRetry: () => void;
  isRetrying: boolean;
}

/** Only a 404 (or a disabled query, which has no error) means the record is gone; anything else is retryable. */
export function RecordLoadFailed({
  error,
  notFoundTitle,
  loadErrorTitle,
  onRetry,
  isRetrying,
}: RecordLoadFailedProps) {
  if (error && !(error instanceof ApiRequestError && error.status === 404)) {
    return (
      <div>
        <EmptyState title={loadErrorTitle} description="Please try again." />
        <button type="button" className={styles.button} onClick={onRetry} disabled={isRetrying}>
          Retry
        </button>
      </div>
    );
  }
  return <EmptyState title={notFoundTitle} description="It may have been deleted." />;
}
