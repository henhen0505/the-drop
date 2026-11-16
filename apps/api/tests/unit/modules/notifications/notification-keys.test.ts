import { describe, expect, it } from 'vitest';
import { NOTIFICATION_TYPES } from '@the-drop/types';
import { dedupKeys, eventLocalDate } from '../../../../src/modules/notifications/notification-keys';

describe('dedupKeys', () => {
  it('builds EVENT_TOMORROW from the event-local date', () => {
    expect(
      dedupKeys.EVENT_TOMORROW({
        eventId: 'e1',
        startsAt: new Date('2026-10-03T01:00:00Z'),
        timezone: 'America/New_York',
      }),
    ).toEqual({ type: 'EVENT_TOMORROW', dedupKey: 'EVENT_TOMORROW:e1:2026-10-02' });
  });
  it('builds EVENT_CANCELLED', () => {
    expect(dedupKeys.EVENT_CANCELLED({ eventId: 'e1' })).toEqual({
      type: 'EVENT_CANCELLED',
      dedupKey: 'EVENT_CANCELLED:e1',
    });
  });
  it('builds EVENT_RESCHEDULED', () => {
    expect(dedupKeys.EVENT_RESCHEDULED({ eventId: 'e1' })).toEqual({
      type: 'EVENT_RESCHEDULED',
      dedupKey: 'EVENT_RESCHEDULED:e1',
    });
  });
  it('builds ARTIST_NEW_EVENT without the artist id', () => {
    expect(dedupKeys.ARTIST_NEW_EVENT({ eventId: 'e1' })).toEqual({
      type: 'ARTIST_NEW_EVENT',
      dedupKey: 'ARTIST_NEW_EVENT:e1',
    });
  });
  it('builds SUBMISSION_APPROVED', () => {
    expect(dedupKeys.SUBMISSION_APPROVED({ submissionId: 's1' })).toEqual({
      type: 'SUBMISSION_APPROVED',
      dedupKey: 'SUBMISSION_APPROVED:s1',
    });
  });
  it('builds SUBMISSION_REJECTED', () => {
    expect(dedupKeys.SUBMISSION_REJECTED({ submissionId: 's1' })).toEqual({
      type: 'SUBMISSION_REJECTED',
      dedupKey: 'SUBMISSION_REJECTED:s1',
    });
  });
  it('builds ROLE_CHANGED from the user, the millisecond ISO timestamp and the role', () => {
    expect(
      dedupKeys.ROLE_CHANGED({
        userId: 'u1',
        roleChangedAt: new Date('2026-11-07T03:04:05.678Z'),
        role: 'PROMOTER',
      }),
    ).toEqual({
      type: 'ROLE_CHANGED',
      dedupKey: 'ROLE_CHANGED:u1:2026-11-07T03:04:05.678Z:PROMOTER',
    });
  });
  it('gives ROLE_CHANGED different keys for the same user and timestamp with different roles', () => {
    const base = { userId: 'u1', roleChangedAt: new Date('2026-11-07T03:04:05.678Z') };
    expect(dedupKeys.ROLE_CHANGED({ ...base, role: 'PROMOTER' }).dedupKey).not.toBe(
      dedupKeys.ROLE_CHANGED({ ...base, role: 'USER' }).dedupKey,
    );
  });
  it('builds PROMOTER_APPLICATION_REJECTED from the application id', () => {
    expect(dedupKeys.PROMOTER_APPLICATION_REJECTED({ applicationId: 'a1' })).toEqual({
      type: 'PROMOTER_APPLICATION_REJECTED',
      dedupKey: 'PROMOTER_APPLICATION_REJECTED:a1',
    });
  });
  it('builds REPORT_REVIEWED from the report id', () => {
    expect(dedupKeys.REPORT_REVIEWED({ reportId: 'r1' })).toEqual({
      type: 'REPORT_REVIEWED',
      dedupKey: 'REPORT_REVIEWED:r1',
    });
  });
  it('has exactly one builder per notification type', () => {
    expect(Object.keys(dedupKeys).sort()).toEqual([...NOTIFICATION_TYPES].sort());
  });
});

describe('eventLocalDate', () => {
  const instant = new Date('2026-11-07T03:00:00Z');

  it('gives the local calendar date in each zone', () => {
    expect(eventLocalDate(instant, 'America/Los_Angeles')).toBe('2026-11-06');
    expect(eventLocalDate(instant, 'America/New_York')).toBe('2026-11-06');
    expect(eventLocalDate(instant, 'UTC')).toBe('2026-11-07');
    expect(eventLocalDate(instant, 'Asia/Tokyo')).toBe('2026-11-07');
  });

  it('follows DST: the offset flips on the transition day', () => {
    // US spring forward 2026-03-08 (07:00Z): 04:30Z is 23:30 EST the day before, 07:30Z is 03:30 EDT.
    expect(eventLocalDate(new Date('2026-03-08T04:30:00Z'), 'America/New_York')).toBe('2026-03-07');
    expect(eventLocalDate(new Date('2026-03-08T07:30:00Z'), 'America/New_York')).toBe('2026-03-08');
    // US fall back 2026-11-01 (06:00Z): 04:30Z is 00:30 EDT; 05:30Z is 01:30 EDT; 06:30Z is 01:30 EST.
    expect(eventLocalDate(new Date('2026-11-01T04:30:00Z'), 'America/New_York')).toBe('2026-11-01');
    expect(eventLocalDate(new Date('2026-11-01T06:30:00Z'), 'America/New_York')).toBe('2026-11-01');
    // 03:59Z on fall-back day is still Oct 31 at 23:59 EDT; 04:00Z is Nov 1 00:00 EDT.
    expect(eventLocalDate(new Date('2026-11-01T03:59:00Z'), 'America/New_York')).toBe('2026-10-31');
    expect(eventLocalDate(new Date('2026-11-01T04:00:00Z'), 'America/New_York')).toBe('2026-11-01');
  });

  it('falls back to the UTC date for an invalid or empty zone, without throwing', () => {
    expect(eventLocalDate(instant, 'Not/AZone')).toBe('2026-11-07');
    expect(eventLocalDate(instant, '')).toBe('2026-11-07');
    // Offset strings: Intl would read +05:00 as UTC+5 where Postgres reads UTC-5, so they take the UTC fallback.
    expect(eventLocalDate(new Date('2026-11-07T22:00:00Z'), '+05:00')).toBe('2026-11-07');
    expect(eventLocalDate(new Date('2026-11-07T22:00:00Z'), 'UTC+5')).toBe('2026-11-07');
    expect(eventLocalDate(instant, undefined as unknown as string)).toBe('2026-11-07');
  });
});
