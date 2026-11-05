import type { NotificationType } from '@the-drop/types';

interface Keyed<T extends NotificationType> {
  type: T;
  dedupKey: string;
}

// Each builder returns the type together with its key so a caller cannot attach one type's key to
// another. The formats are mirrored by the backfill in migration 0006; change both or neither.
// satisfies Record<NotificationType, ...> makes a new notification type fail typecheck until it has a builder.
export const dedupKeys = {
  EVENT_TOMORROW: (p: { eventId: string; eventDate: string }): Keyed<'EVENT_TOMORROW'> => ({
    type: 'EVENT_TOMORROW',
    dedupKey: `EVENT_TOMORROW:${p.eventId}:${p.eventDate}`,
  }),
  EVENT_CANCELLED: (p: { eventId: string }): Keyed<'EVENT_CANCELLED'> => ({
    type: 'EVENT_CANCELLED',
    dedupKey: `EVENT_CANCELLED:${p.eventId}`,
  }),
  EVENT_RESCHEDULED: (p: { eventId: string }): Keyed<'EVENT_RESCHEDULED'> => ({
    type: 'EVENT_RESCHEDULED',
    dedupKey: `EVENT_RESCHEDULED:${p.eventId}`,
  }),
  ARTIST_NEW_EVENT: (p: { eventId: string }): Keyed<'ARTIST_NEW_EVENT'> => ({
    type: 'ARTIST_NEW_EVENT',
    dedupKey: `ARTIST_NEW_EVENT:${p.eventId}`,
  }),
  SUBMISSION_APPROVED: (p: { submissionId: string }): Keyed<'SUBMISSION_APPROVED'> => ({
    type: 'SUBMISSION_APPROVED',
    dedupKey: `SUBMISSION_APPROVED:${p.submissionId}`,
  }),
  SUBMISSION_REJECTED: (p: { submissionId: string }): Keyed<'SUBMISSION_REJECTED'> => ({
    type: 'SUBMISSION_REJECTED',
    dedupKey: `SUBMISSION_REJECTED:${p.submissionId}`,
  }),
} satisfies Record<NotificationType, (payload: never) => Keyed<NotificationType>>;
