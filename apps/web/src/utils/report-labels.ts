import type { ReportReason, ReportResolution, ReportStatus } from '@the-drop/types';

// Typed against the shared unions so a new reason/resolution there breaks this build (a runtime
// import from the CommonJS types package would break vite build). Insertion order is picker order.
export const REPORT_REASON_LABELS = {
  WRONG_DATE_TIME: 'Wrong date or time',
  WRONG_VENUE: 'Wrong venue',
  WRONG_LINEUP: 'Wrong lineup',
  BROKEN_TICKET_LINK: 'Broken ticket link',
  CANCELLED_OR_POSTPONED: 'Cancelled or postponed',
  DUPLICATE: 'Duplicate of another listing',
  SPAM: 'Spam',
  SCAM: 'Scam',
  INAPPROPRIATE: 'Inappropriate content',
  OTHER: 'Something else',
} satisfies Record<ReportReason, string>;

export const REPORT_REASON_OPTIONS = Object.entries(REPORT_REASON_LABELS) as [
  ReportReason,
  string,
][];

const RESOLUTION_LABELS = {
  EVENT_UPDATED: 'The listing was updated.',
  EVENT_CANCELLED: 'The listing was marked as cancelled.',
  EVENT_UNPUBLISHED: 'The listing was taken down.',
  EVENT_MERGED: 'The listing was merged with another one.',
  ALREADY_FIXED: 'The listing had already been fixed.',
} satisfies Record<ReportResolution, string>;

/** Admin-facing names for each resolution (the reporter-facing sentences are above). */
export const RESOLUTION_CHOICE_LABELS = {
  EVENT_UPDATED: 'Listing updated (edited or merged)',
  EVENT_CANCELLED: 'Event cancelled',
  EVENT_UNPUBLISHED: 'Listing unpublished',
  EVENT_MERGED: 'Merged into another listing',
  ALREADY_FIXED: 'Already fixed',
} satisfies Record<ReportResolution, string>;

/** Plain-language status line for a report. */
export function describeReportOutcome(
  status: ReportStatus,
  resolution: ReportResolution | null,
): string {
  if (status === 'OPEN') return 'Under review';
  if (status === 'DISMISSED') return 'Reviewed. No changes were made to the listing.';
  return resolution ? `Resolved. ${RESOLUTION_LABELS[resolution]}` : 'Resolved';
}

export function formatReportDate(value: string): string {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(value));
}
