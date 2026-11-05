import { describe, expect, it } from 'vitest';
import { NOTIFICATION_TYPES } from '@the-drop/types';
import { dedupKeys } from '../../../../src/modules/notifications/notification-keys';

describe('dedupKeys', () => {
  it('builds EVENT_TOMORROW from event id and date', () => {
    expect(dedupKeys.EVENT_TOMORROW({ eventId: 'e1', eventDate: '2026-10-02' })).toEqual({
      type: 'EVENT_TOMORROW',
      dedupKey: 'EVENT_TOMORROW:e1:2026-10-02',
    });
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
  it('has exactly one builder per notification type', () => {
    expect(Object.keys(dedupKeys).sort()).toEqual([...NOTIFICATION_TYPES].sort());
  });
});
