import type { NotificationType } from '@the-drop/types';
import { logger } from '../../utils/logger';
import { isValidTimeZone } from '../../utils/timezone';

interface Keyed<T extends NotificationType> {
  type: T;
  dedupKey: string;
}

/**
 * The calendar date (YYYY-MM-DD) of an instant in the given IANA zone. DST is handled by Intl, and the
 * migration that re-keyed EVENT_TOMORROW uses to_char(starts_at AT TIME ZONE timezone, 'YYYY-MM-DD'),
 * which gives the same date for IANA zone names, given the same tzdata version on both sides (the
 * migration skips any other value, which keeps its UTC-date key, matching the fallback here).
 * Anything that is not an IANA name, including offset strings, falls back to the UTC date with a
 * warning so one bad row cannot stop the scan (every write path validates zones, so this should not
 * happen).
 */
export function eventLocalDate(startsAt: Date, timeZone: string): string {
  try {
    // Intl would accept offset strings (read as UTC+5 where Postgres reads UTC-5) and an undefined zone
    // (the host's zone); only IANA names go through, everything else takes the UTC fallback.
    if (!isValidTimeZone(timeZone)) throw new RangeError('not an IANA time zone');
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(startsAt);
    const part = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
    return `${part('year').padStart(4, '0')}-${part('month')}-${part('day')}`;
  } catch {
    logger.warn({ timeZone }, 'eventLocalDate: unknown time zone, using the UTC date');
    return startsAt.toISOString().slice(0, 10);
  }
}

// Each builder returns the type together with its key so a caller cannot attach one type's key to
// another. The formats are mirrored by the backfills in migration 0006 and, for the EVENT_TOMORROW
// date (the event-local date, eventLocalDate above), migration 0009_event_tomorrow_local_date;
// change both or neither.
// satisfies Record<NotificationType, ...> makes a new notification type fail typecheck until it has a builder.
export const dedupKeys = {
  // Takes the instant and zone, not a date, so a caller cannot pass a UTC date by mistake.
  EVENT_TOMORROW: (p: {
    eventId: string;
    startsAt: Date;
    timezone: string;
  }): Keyed<'EVENT_TOMORROW'> => ({
    type: 'EVENT_TOMORROW',
    dedupKey: `EVENT_TOMORROW:${p.eventId}:${eventLocalDate(p.startsAt, p.timezone)}`,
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
  // roleChangedAt.toISOString() is millisecond precision (node-postgres parses the microsecond
  // timestamptz into a JS Date), so this key is defined here only and must not be rebuilt in SQL.
  // The role is in the key so two opposite changes in the same millisecond do not collide.
  ROLE_CHANGED: (p: {
    userId: string;
    roleChangedAt: Date;
    role: 'USER' | 'PROMOTER';
  }): Keyed<'ROLE_CHANGED'> => ({
    type: 'ROLE_CHANGED',
    dedupKey: `ROLE_CHANGED:${p.userId}:${p.roleChangedAt.toISOString()}:${p.role}`,
  }),
  PROMOTER_APPLICATION_REJECTED: (p: {
    applicationId: string;
  }): Keyed<'PROMOTER_APPLICATION_REJECTED'> => ({
    type: 'PROMOTER_APPLICATION_REJECTED',
    dedupKey: `PROMOTER_APPLICATION_REJECTED:${p.applicationId}`,
  }),
  // A report is closed once (status moves OPEN -> RESOLVED/DISMISSED, never back), so the id alone is unique.
  REPORT_REVIEWED: (p: { reportId: string }): Keyed<'REPORT_REVIEWED'> => ({
    type: 'REPORT_REVIEWED',
    dedupKey: `REPORT_REVIEWED:${p.reportId}`,
  }),
} satisfies Record<NotificationType, (payload: never) => Keyed<NotificationType>>;
