import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));

vi.mock('../../../../src/config', () => ({
  config: { logging: { pretty: false }, submissions: { promoterAutoPublishAfter: 3 } },
}));

import { config } from '../../../../src/config';
import { db } from '../../../../src/db/client';
import { events } from '../../../../src/db/schema/events';
import { notificationPreferences, notifications } from '../../../../src/db/schema/notifications';
import { promoterApplications } from '../../../../src/db/schema/promoter-applications';
import { users } from '../../../../src/db/schema/users';
import { dedupKeys } from '../../../../src/modules/notifications/notification-keys';
import {
  scanArtistNewEvent,
  scanEventCancelled,
  scanEventRescheduled,
  scanEventTomorrow,
  scanPromoterApplicationRejections,
  scanRoleChanges,
  scanSubmissionUpdates,
} from '../../../../src/modules/notifications/notification-triggers';
import {
  insertsInto,
  installFakeDb,
  selectedKeys,
  stepArg,
  tableOf,
  whereOf,
  type OpResolver,
  type RecordedOp,
} from '../../../helpers/fake-db';

const dialect = new PgDialect();

interface World {
  mainRows?: Record<string, unknown>[];
  prefsRows?: Record<string, unknown>[];
  // Keys the DB would reject via ON CONFLICT DO NOTHING.
  conflictingKeys?: string[];
}

function world(w: World): OpResolver {
  return (op) => {
    if (op.root === 'insert' && tableOf(op) === notifications) {
      // DO NOTHING returns no row for a conflicting dedupKey.
      const values = (stepArg(op, 'values') as Record<string, unknown>[] | undefined) ?? [];
      const conflicts = new Set(w.conflictingKeys ?? []);
      return values
        .filter((v) => !conflicts.has(v.dedupKey as string))
        .map((_, i) => ({ id: `fake-notification-${i}` }));
    }
    if (op.root !== 'select') return undefined;
    const table = tableOf(op);
    if (table === notificationPreferences) return w.prefsRows ?? [];
    return w.mainRows ?? [];
  };
}

let ops: RecordedOp[] = [];

function useWorld(w: World): void {
  ops = installFakeDb(db as never, [], world(w)).ops;
}

function insertOp(): RecordedOp | undefined {
  return insertsInto(ops, notifications)[0];
}

function insertedValues(): Record<string, unknown>[] {
  const op = insertOp();
  if (!op) return [];
  return stepArg(op, 'values') as Record<string, unknown>[];
}

describe('scanEventTomorrow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates a notification for a user with an active state on an event starting within 25 hours', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          title: 'Knock2 Live',
          startsAt: new Date('2026-10-09T20:00:00Z'),
          timezone: 'America/New_York',
        },
      ],
    });

    const count = await scanEventTomorrow();

    expect(count).toBe(1);
    expect(insertedValues()).toEqual([
      expect.objectContaining({
        userId: 'u1',
        type: 'EVENT_TOMORROW',
        dedupKey: 'EVENT_TOMORROW:ev1:2026-10-09',
        data: { eventId: 'ev1', eventDate: '2026-10-09' },
      }),
    ]);
  });

  it('inserts with onConflictDoNothing so unique-index conflicts are skipped', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          title: 'Knock2 Live',
          startsAt: new Date('2026-10-09T20:00:00Z'),
          timezone: 'America/New_York',
        },
      ],
    });

    await scanEventTomorrow();

    const op = insertOp();
    expect(op && stepArg(op, 'onConflictDoNothing')).toEqual({
      target: [notifications.userId, notifications.dedupKey],
    });
    expect(ops.some((o) => o.root === 'select' && tableOf(o) === notifications)).toBe(false);
  });

  it('skips a user who has turned the eventTomorrow preference off', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          title: 'Knock2 Live',
          startsAt: new Date('2026-10-09T20:00:00Z'),
          timezone: 'America/New_York',
        },
      ],
      prefsRows: [
        {
          userId: 'u1',
          eventTomorrow: false,
          eventCancelled: true,
          eventRescheduled: true,
          artistNewEvent: true,
          submissionUpdates: true,
        },
      ],
    });

    const count = await scanEventTomorrow();

    expect(count).toBe(0);
    expect(ops.some((op) => op.root === 'insert')).toBe(false);
  });

  it('skips a candidate already notified for the same event on the same date', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          title: 'Knock2 Live',
          startsAt: new Date('2026-10-09T20:00:00Z'),
          timezone: 'America/New_York',
        },
      ],
      conflictingKeys: ['EVENT_TOMORROW:ev1:2026-10-09'],
    });

    const count = await scanEventTomorrow();

    expect(count).toBe(0);
    expect(insertsInto(ops, notifications)).toHaveLength(1);
  });

  it('does not suppress a rescheduled event whose startsAt date has changed', async () => {
    // Original notification was sent for the event's original Oct 9 startsAt. The event was then
    // postponed to Oct 20; the key includes the date, so the old Oct 9 key must not collide.
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          title: 'Knock2 Live',
          startsAt: new Date('2026-10-20T20:00:00Z'),
          timezone: 'America/New_York',
        },
      ],
      conflictingKeys: ['EVENT_TOMORROW:ev1:2026-10-09'],
    });

    const count = await scanEventTomorrow();

    expect(count).toBe(1);
    expect(insertedValues()).toEqual([
      expect.objectContaining({
        userId: 'u1',
        type: 'EVENT_TOMORROW',
        dedupKey: 'EVENT_TOMORROW:ev1:2026-10-20',
        data: { eventId: 'ev1', eventDate: '2026-10-20' },
      }),
    ]);
  });
});

describe('scanEventTomorrow -- event-local date', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('selects the event timezone', async () => {
    useWorld({ mainRows: [] });
    await scanEventTomorrow();
    const select = ops.find((op) => op.root === 'select' && selectedKeys(op).includes('startsAt'));
    expect(select).toBeDefined();
    expect(selectedKeys(select!)).toContain('timezone');
  });

  it('keys and labels a 10pm Eastern show with its local date, not the UTC date', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          title: 'Late Show',
          startsAt: new Date('2026-11-07T03:00:00Z'),
          timezone: 'America/New_York',
        },
      ],
    });

    await scanEventTomorrow();

    expect(insertedValues()).toEqual([
      expect.objectContaining({
        dedupKey: 'EVENT_TOMORROW:ev1:2026-11-06',
        data: { eventId: 'ev1', eventDate: '2026-11-06' },
      }),
    ]);
  });

  it('uses each row its own zone', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          title: 'A',
          startsAt: new Date('2026-11-07T03:00:00Z'),
          timezone: 'America/Los_Angeles',
        },
        {
          userId: 'u1',
          eventId: 'ev2',
          title: 'B',
          startsAt: new Date('2026-11-07T03:00:00Z'),
          timezone: 'UTC',
        },
      ],
    });

    await scanEventTomorrow();

    expect(insertedValues().map((v) => v.dedupKey)).toEqual([
      'EVENT_TOMORROW:ev1:2026-11-06',
      'EVENT_TOMORROW:ev2:2026-11-07',
    ]);
  });

  it('falls back to the UTC date for a bad zone instead of failing the scan', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          title: 'A',
          startsAt: new Date('2026-11-07T03:00:00Z'),
          timezone: 'Not/AZone',
        },
      ],
    });

    await expect(scanEventTomorrow()).resolves.toBe(1);
    expect(insertedValues()[0]).toMatchObject({ dedupKey: 'EVENT_TOMORROW:ev1:2026-11-07' });
  });
});

describe('scanEventCancelled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates a notification for a user with an active state on a newly cancelled event', async () => {
    useWorld({ mainRows: [{ userId: 'u1', eventId: 'ev1', title: 'Knock2 Live' }] });

    const count = await scanEventCancelled();

    expect(count).toBe(1);
    expect(insertedValues()).toEqual([
      expect.objectContaining({
        userId: 'u1',
        type: 'EVENT_CANCELLED',
        dedupKey: 'EVENT_CANCELLED:ev1',
        data: { eventId: 'ev1' },
      }),
    ]);
  });

  it('skips a candidate that already has a matching notification', async () => {
    useWorld({
      mainRows: [{ userId: 'u1', eventId: 'ev1', title: 'Knock2 Live' }],
      conflictingKeys: ['EVENT_CANCELLED:ev1'],
    });

    const count = await scanEventCancelled();

    expect(count).toBe(0);
    expect(insertsInto(ops, notifications)).toHaveLength(1);
  });

  it('skips a user who has turned the eventCancelled preference off but still notifies an opted-in user', async () => {
    useWorld({
      mainRows: [
        { userId: 'u1', eventId: 'ev1', title: 'Knock2 Live' },
        { userId: 'u2', eventId: 'ev1', title: 'Knock2 Live' },
      ],
      prefsRows: [
        {
          userId: 'u1',
          eventTomorrow: true,
          eventCancelled: false,
          eventRescheduled: true,
          artistNewEvent: true,
          submissionUpdates: true,
        },
        {
          userId: 'u2',
          eventTomorrow: true,
          eventCancelled: true,
          eventRescheduled: true,
          artistNewEvent: true,
          submissionUpdates: true,
        },
      ],
    });

    const count = await scanEventCancelled();

    expect(count).toBe(1);
    const values = insertedValues();
    expect(values).toHaveLength(1);
    expect(values[0]).toMatchObject({ userId: 'u2' });
    expect(values.some((v) => v.userId === 'u1')).toBe(false);
  });
});

describe('scanEventRescheduled', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('filters on POSTPONED, not any updated PUBLISHED event', async () => {
    useWorld({ mainRows: [] });

    await scanEventRescheduled();

    const mainSelect = ops.find((op) => op.root === 'select' && tableOf(op) === events);
    const where = whereOf(mainSelect, dialect);
    expect(where.params).toContain('POSTPONED');
    expect(where.params).not.toContain('PUBLISHED');
  });

  it('creates a notification for a user with an active state on a postponed event', async () => {
    useWorld({ mainRows: [{ userId: 'u1', eventId: 'ev1', title: 'Knock2 Live' }] });

    const count = await scanEventRescheduled();

    expect(count).toBe(1);
    expect(insertedValues()).toEqual([
      expect.objectContaining({
        userId: 'u1',
        type: 'EVENT_RESCHEDULED',
        dedupKey: 'EVENT_RESCHEDULED:ev1',
        data: { eventId: 'ev1' },
      }),
    ]);
  });

  it('skips a user who has turned the eventRescheduled preference off but still notifies an opted-in user', async () => {
    useWorld({
      mainRows: [
        { userId: 'u1', eventId: 'ev1', title: 'Knock2 Live' },
        { userId: 'u2', eventId: 'ev1', title: 'Knock2 Live' },
      ],
      prefsRows: [
        {
          userId: 'u1',
          eventTomorrow: true,
          eventCancelled: true,
          eventRescheduled: false,
          artistNewEvent: true,
          submissionUpdates: true,
        },
        {
          userId: 'u2',
          eventTomorrow: true,
          eventCancelled: true,
          eventRescheduled: true,
          artistNewEvent: true,
          submissionUpdates: true,
        },
      ],
    });

    const count = await scanEventRescheduled();

    expect(count).toBe(1);
    const values = insertedValues();
    expect(values).toHaveLength(1);
    expect(values[0]).toMatchObject({ userId: 'u2' });
    expect(values.some((v) => v.userId === 'u1')).toBe(false);
  });
});

describe('scanArtistNewEvent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('creates a notification for a follower of the artist on a newly published event', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          eventTitle: 'Knock2 Live',
          artistId: 'a1',
          artistName: 'Knock2',
        },
      ],
    });

    const count = await scanArtistNewEvent();

    expect(count).toBe(1);
    expect(insertedValues()).toEqual([
      expect.objectContaining({
        userId: 'u1',
        type: 'ARTIST_NEW_EVENT',
        dedupKey: 'ARTIST_NEW_EVENT:ev1',
        data: { eventId: 'ev1', artistId: 'a1' },
      }),
    ]);
  });

  it('sends exactly one notification when a user follows two artists on the same new event', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          eventTitle: 'Knock2 b2b Subtronics',
          artistId: 'a1',
          artistName: 'Knock2',
        },
        {
          userId: 'u1',
          eventId: 'ev1',
          eventTitle: 'Knock2 b2b Subtronics',
          artistId: 'a2',
          artistName: 'Subtronics',
        },
      ],
    });

    const count = await scanArtistNewEvent();

    expect(count).toBe(1);
    const values = insertedValues();
    expect(values).toHaveLength(1);
    expect(values[0]).toMatchObject({
      userId: 'u1',
      dedupKey: 'ARTIST_NEW_EVENT:ev1',
      title: 'Knock2 just announced Knock2 b2b Subtronics',
    });
    expect(insertsInto(ops, notifications)).toHaveLength(1);
  });

  it('skips a user who has turned the artistNewEvent preference off but still notifies an opted-in user', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          eventTitle: 'Knock2 Live',
          artistId: 'a1',
          artistName: 'Knock2',
        },
        {
          userId: 'u2',
          eventId: 'ev1',
          eventTitle: 'Knock2 Live',
          artistId: 'a1',
          artistName: 'Knock2',
        },
      ],
      prefsRows: [
        {
          userId: 'u1',
          eventTomorrow: true,
          eventCancelled: true,
          eventRescheduled: true,
          artistNewEvent: false,
          submissionUpdates: true,
        },
        {
          userId: 'u2',
          eventTomorrow: true,
          eventCancelled: true,
          eventRescheduled: true,
          artistNewEvent: true,
          submissionUpdates: true,
        },
      ],
    });

    const count = await scanArtistNewEvent();

    expect(count).toBe(1);
    const values = insertedValues();
    expect(values).toHaveLength(1);
    expect(values[0]).toMatchObject({ userId: 'u2' });
    expect(values.some((v) => v.userId === 'u1')).toBe(false);
  });
});

describe('scanSubmissionUpdates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('maps a MERGED submission to SUBMISSION_APPROVED and includes the merged event id', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          submissionId: 'sub1',
          status: 'MERGED',
          eventTitle: 'Knock2 Live',
          mergedEventId: 'ev1',
        },
      ],
    });

    const count = await scanSubmissionUpdates();

    expect(count).toBe(1);
    expect(insertedValues()).toEqual([
      expect.objectContaining({
        userId: 'u1',
        type: 'SUBMISSION_APPROVED',
        dedupKey: 'SUBMISSION_APPROVED:sub1',
        data: { submissionId: 'sub1', eventId: 'ev1' },
      }),
    ]);
  });

  it('maps a REJECTED submission to SUBMISSION_REJECTED with no event id', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          submissionId: 'sub1',
          status: 'REJECTED',
          eventTitle: 'Knock2 Live',
          mergedEventId: null,
        },
      ],
    });

    const count = await scanSubmissionUpdates();

    expect(count).toBe(1);
    expect(insertedValues()).toEqual([
      expect.objectContaining({
        userId: 'u1',
        type: 'SUBMISSION_REJECTED',
        dedupKey: 'SUBMISSION_REJECTED:sub1',
        data: { submissionId: 'sub1' },
      }),
    ]);
  });

  it('skips a user who has turned the submissionUpdates preference off but still notifies an opted-in user', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          submissionId: 'sub1',
          status: 'MERGED',
          eventTitle: 'Knock2 Live',
          mergedEventId: 'ev1',
        },
        {
          userId: 'u2',
          submissionId: 'sub2',
          status: 'MERGED',
          eventTitle: 'Knock2 Live',
          mergedEventId: 'ev1',
        },
      ],
      prefsRows: [
        {
          userId: 'u1',
          eventTomorrow: true,
          eventCancelled: true,
          eventRescheduled: true,
          artistNewEvent: true,
          submissionUpdates: false,
        },
        {
          userId: 'u2',
          eventTomorrow: true,
          eventCancelled: true,
          eventRescheduled: true,
          artistNewEvent: true,
          submissionUpdates: true,
        },
      ],
    });

    const count = await scanSubmissionUpdates();

    expect(count).toBe(1);
    const values = insertedValues();
    expect(values).toHaveLength(1);
    expect(values[0]).toMatchObject({ userId: 'u2' });
    expect(values.some((v) => v.userId === 'u1')).toBe(false);
  });
});

describe('insertNotifications chunking', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('splits more than 1000 candidates across inserts and sums the inserted counts', async () => {
    const mainRows = Array.from({ length: 2500 }, (_, i) => ({
      userId: `u${i}`,
      eventId: 'ev1',
      title: 'Knock2 Live',
    }));
    useWorld({ mainRows });

    const count = await scanEventCancelled();

    const inserts = insertsInto(ops, notifications);
    expect(inserts).toHaveLength(3);
    expect(inserts.map((op) => (stepArg(op, 'values') as unknown[]).length)).toEqual([
      1000, 1000, 500,
    ]);
    expect(count).toBe(2500);
  });

  it('selects preferences for 2500 distinct users in chunks of 1000, 1000 and 500 ids', async () => {
    const mainRows = Array.from({ length: 2500 }, (_, i) => ({
      userId: `u${i}`,
      eventId: 'ev1',
      title: 'Knock2 Live',
    }));
    useWorld({ mainRows });

    await scanEventCancelled();

    const prefSelects = ops.filter(
      (op) => op.root === 'select' && tableOf(op) === notificationPreferences,
    );
    expect(prefSelects).toHaveLength(3);
    // The only bind params in the where clause are the inArray ids.
    expect(prefSelects.map((op) => whereOf(op, dialect).params.length)).toEqual([1000, 1000, 500]);
  });

  it('dedupes a duplicate straddling the chunk boundary before chunking', async () => {
    // Row 999 ends chunk 1 and row 1000 would start chunk 2; both are (u999, EVENT_CANCELLED:ev1).
    const mainRows = Array.from({ length: 2500 }, (_, i) => ({
      userId: i === 1000 ? 'u999' : `u${i}`,
      eventId: 'ev1',
      title: 'Knock2 Live',
    }));
    useWorld({ mainRows });

    const count = await scanEventCancelled();

    const inserts = insertsInto(ops, notifications);
    const chunks = inserts.map((op) => stepArg(op, 'values') as Record<string, unknown>[]);
    expect(chunks.map((c) => c.length)).toEqual([1000, 1000, 499]);
    const all = chunks.flat();
    expect(all.filter((v) => v.userId === 'u999')).toHaveLength(1);
    expect(new Set(all.map((v) => v.userId)).size).toBe(2499);
    expect(count).toBe(2499);
  });
});

describe('scanRoleChanges', () => {
  const changedAt = new Date('2026-11-07T03:04:05.678Z');

  beforeEach(() => {
    vi.clearAllMocks();
    config.submissions.promoterAutoPublishAfter = 3;
  });

  it('tells a new promoter how many approvals unlock auto-publish', async () => {
    useWorld({ mainRows: [{ userId: 'u1', role: 'PROMOTER', roleChangedAt: changedAt }] });

    const count = await scanRoleChanges();

    expect(count).toBe(1);
    expect(insertedValues()).toEqual([
      {
        userId: 'u1',
        type: 'ROLE_CHANGED',
        dedupKey: 'ROLE_CHANGED:u1:2026-11-07T03:04:05.678Z:PROMOTER',
        title: "You're now a promoter on The Drop",
        body: 'Once 3 of your submissions are approved, new ones publish automatically.',
        data: { role: 'PROMOTER' },
      },
    ]);
  });

  it('uses the alternate sentence when the threshold is 0', async () => {
    config.submissions.promoterAutoPublishAfter = 0;
    useWorld({ mainRows: [{ userId: 'u1', role: 'PROMOTER', roleChangedAt: changedAt }] });

    await scanRoleChanges();

    expect(insertedValues()[0]).toMatchObject({
      title: "You're now a promoter on The Drop",
      body: 'Your submissions now publish automatically.',
    });
  });

  it('uses the singular verb when the threshold is 1', async () => {
    config.submissions.promoterAutoPublishAfter = 1;
    useWorld({ mainRows: [{ userId: 'u1', role: 'PROMOTER', roleChangedAt: changedAt }] });

    await scanRoleChanges();

    expect(insertedValues()[0]?.body).toBe(
      'Once 1 of your submissions is approved, new ones publish automatically.',
    );
  });

  it('tells a demoted user their submissions will be reviewed', async () => {
    useWorld({ mainRows: [{ userId: 'u1', role: 'USER', roleChangedAt: changedAt }] });

    await scanRoleChanges();

    expect(insertedValues()).toEqual([
      expect.objectContaining({
        type: 'ROLE_CHANGED',
        title: 'Your promoter access was removed',
        body: 'New submissions will be reviewed before they go live.',
        data: { role: 'USER' },
      }),
    ]);
  });

  it('takes the key from the builder', async () => {
    useWorld({ mainRows: [{ userId: 'u1', role: 'USER', roleChangedAt: changedAt }] });

    await scanRoleChanges();

    expect(insertedValues()[0]?.dedupKey).toBe(
      dedupKeys.ROLE_CHANGED({ userId: 'u1', roleChangedAt: changedAt, role: 'USER' }).dedupKey,
    );
  });

  it('queries USER and PROMOTER only, over a literal 24 hour window', async () => {
    useWorld({ mainRows: [] });

    await scanRoleChanges();

    const select = ops.find((op) => op.root === 'select' && tableOf(op) === users);
    const where = whereOf(select, dialect);
    expect(where.sql).toContain("interval '24 hours'");
    expect(where.sql).toContain('"users"."role_changed_at" >= now()');
    expect(where.sql).toContain('"users"."role_changed_at" <= now()');
    expect(where.params).toEqual(['USER', 'PROMOTER']);
  });

  it('does not read notification preferences', async () => {
    useWorld({ mainRows: [{ userId: 'u1', role: 'USER', roleChangedAt: changedAt }] });

    await scanRoleChanges();

    expect(ops.some((op) => op.root === 'select' && tableOf(op) === notificationPreferences)).toBe(
      false,
    );
  });

  it('reports zero when the key already exists', async () => {
    useWorld({
      mainRows: [{ userId: 'u1', role: 'USER', roleChangedAt: changedAt }],
      conflictingKeys: ['ROLE_CHANGED:u1:2026-11-07T03:04:05.678Z:USER'],
    });

    expect(await scanRoleChanges()).toBe(0);
  });
});

describe('scanPromoterApplicationRejections', () => {
  const row = { userId: 'u1', applicationId: 'a1', reviewNotes: 'internal note' };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends the fixed copy and only the application id as data', async () => {
    useWorld({ mainRows: [row] });

    const count = await scanPromoterApplicationRejections();

    expect(count).toBe(1);
    expect(insertedValues()).toEqual([
      {
        userId: 'u1',
        type: 'PROMOTER_APPLICATION_REJECTED',
        dedupKey: 'PROMOTER_APPLICATION_REJECTED:a1',
        title: "Your promoter application wasn't approved",
        body: 'See your profile for details.',
        data: { applicationId: 'a1' },
      },
    ]);
  });

  it('never selects or copies the review notes', async () => {
    useWorld({ mainRows: [row] });

    await scanPromoterApplicationRejections();

    expect(JSON.stringify(insertedValues())).not.toContain('internal note');
    const select = ops.find((op) => op.root === 'select' && tableOf(op) === promoterApplications);
    expect(selectedKeys(select as RecordedOp)).not.toContain('reviewNotes');
  });

  it('takes the key from the builder', async () => {
    useWorld({ mainRows: [row] });

    await scanPromoterApplicationRejections();

    expect(insertedValues()[0]?.dedupKey).toBe(
      dedupKeys.PROMOTER_APPLICATION_REJECTED({ applicationId: 'a1' }).dedupKey,
    );
  });

  it('queries REJECTED rows over a literal 24 hour window, bounded by now()', async () => {
    useWorld({ mainRows: [] });

    await scanPromoterApplicationRejections();

    const select = ops.find((op) => op.root === 'select' && tableOf(op) === promoterApplications);
    const where = whereOf(select, dialect);
    expect(where.sql).toContain("interval '24 hours'");
    expect(where.sql).toContain('"promoter_applications"."reviewed_at" >= now()');
    expect(where.sql).toContain('"promoter_applications"."reviewed_at" <= now()');
    expect(where.params).toEqual(['REJECTED']);
  });

  it('does not read notification preferences', async () => {
    useWorld({ mainRows: [row] });

    await scanPromoterApplicationRejections();

    expect(ops.some((op) => op.root === 'select' && tableOf(op) === notificationPreferences)).toBe(
      false,
    );
  });

  it('reports zero when the key already exists', async () => {
    useWorld({
      mainRows: [row],
      conflictingKeys: ['PROMOTER_APPLICATION_REJECTED:a1'],
    });

    expect(await scanPromoterApplicationRejections()).toBe(0);
  });
});
