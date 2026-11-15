import { ApiRequestError, conflictDetails, isRetryableConflict } from '../services/api';

export type ReportErrorOutcome =
  /** 409: the caller already has an open report on this listing (no reportId after a race). */
  { kind: 'already-reported' } | { kind: 'message'; message: string };

function isDuplicateTargetError(details: unknown): boolean {
  if (typeof details !== 'object' || details === null) return false;
  return (details as { field?: unknown }).field === 'duplicateOfEventId';
}

/** Maps a failed POST /events/:id/reports to user copy (see api-contracts.md "Event Reports"). */
export function reportErrorOutcome(error: unknown): ReportErrorOutcome {
  const generic: ReportErrorOutcome = {
    kind: 'message',
    message: "Couldn't send your report. Please try again.",
  };
  if (!(error instanceof ApiRequestError)) return generic;

  // Before the generic 409 branches: the retryable one carries no details and a "retry" message.
  if (isRetryableConflict(error)) {
    return {
      kind: 'message',
      message: 'Something else changed at the same moment. Please try again.',
    };
  }

  switch (error.status) {
    case 400:
      if (error.code === 'MALFORMED_REQUEST') {
        return {
          kind: 'message',
          message: "Your request couldn't be read. Please try again.",
        };
      }
      if (error.code === 'VALIDATION_ERROR' && isDuplicateTargetError(error.details)) {
        // Same server message for a missing event, a draft and the event itself; so is this copy.
        return {
          kind: 'message',
          message: "That event isn't a listing. Pick a different one.",
        };
      }
      return { kind: 'message', message: 'Check your report and try again.' };
    case 401:
      return {
        kind: 'message',
        message: 'Your account no longer exists, so the report could not be sent.',
      };
    case 403:
      return { kind: 'message', message: "Admins can't send reports. Edit the listing directly." };
    case 404:
      return { kind: 'message', message: 'This event is no longer available.' };
    case 409:
      // The rare race where the winning report is gone by the lookup has the message but no reportId.
      if (
        typeof conflictDetails(error)?.reportId === 'string' ||
        /already have an open report/i.test(error.message)
      ) {
        return { kind: 'already-reported' };
      }
      // The 10-open cap: the server's own text says what to do.
      return { kind: 'message', message: error.message };
    case 429:
      // The 20-per-day cap and the site-wide per-minute limit share this status; the message differs.
      return { kind: 'message', message: error.message };
    default:
      return generic;
  }
}
