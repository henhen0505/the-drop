import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));

import { db } from '../../../../src/db/client';
import { events } from '../../../../src/db/schema/events';
import { notificationPreferences, notifications } from '../../../../src/db/schema/notifications';
import {
  scanArtistNewEvent,
  scanEventCancelled,
  scanEventRescheduled,
  scanEventTomorrow,
  scanSubmissionUpdates,
} from '../../../../src/modules/notifications/notification-triggers';
import {
  insertsInto,
  installFakeDb,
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
  existingNotified?: Record<string, unknown>[];
}

function world(w: World): OpResolver {
  return (op) => {
    if (op.root === 'insert' && tableOf(op) === notifications) {
      // .returning() with no conflicts: one row back per inserted value.
      const values = (stepArg(op, 'values') as Record<string, unknown>[] | undefined) ?? [];
      return values.map((_, i) => ({ id: `fake-notification-${i}` }));
    }
    if (op.root !== 'select') return undefined;
    const table = tableOf(op);
    if (table === notificationPreferences) return w.prefsRows ?? [];
    if (table === notifications) return w.existingNotified ?? [];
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
        },
      ],
    });

    const count = await scanEventTomorrow();

    expect(count).toBe(1);
    expect(insertedValues()).toEqual([
      expect.objectContaining({
        userId: 'u1',
        type: 'EVENT_TOMORROW',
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
        },
      ],
    });

    await scanEventTomorrow();

    const op = insertOp();
    expect(op?.steps.some((step) => step.name === 'onConflictDoNothing')).toBe(true);
  });

  it('skips a user who has turned the eventTomorrow preference off', async () => {
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          title: 'Knock2 Live',
          startsAt: new Date('2026-10-09T20:00:00Z'),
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
        },
      ],
      existingNotified: [{ userId: 'u1', entityId: 'ev1', eventDate: '2026-10-09' }],
    });

    const count = await scanEventTomorrow();

    expect(count).toBe(0);
    expect(ops.some((op) => op.root === 'insert')).toBe(false);
  });

  it('does not suppress a rescheduled event whose startsAt date has changed', async () => {
    // Original notification was sent for the event's original Oct 9 startsAt. The event was then
    // postponed to Oct 20, so it is a fresh candidate for Oct 19's "tomorrow" scan and must not be
    // dropped just because (userId, eventId) already has a notification on record.
    useWorld({
      mainRows: [
        {
          userId: 'u1',
          eventId: 'ev1',
          title: 'Knock2 Live',
          startsAt: new Date('2026-10-20T20:00:00Z'),
        },
      ],
      existingNotified: [{ userId: 'u1', entityId: 'ev1', eventDate: '2026-10-09' }],
    });

    const count = await scanEventTomorrow();

    expect(count).toBe(1);
    expect(insertedValues()).toEqual([
      expect.objectContaining({
        userId: 'u1',
        type: 'EVENT_TOMORROW',
        data: { eventId: 'ev1', eventDate: '2026-10-20' },
      }),
    ]);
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
      expect.objectContaining({ userId: 'u1', type: 'EVENT_CANCELLED', data: { eventId: 'ev1' } }),
    ]);
  });

  it('skips a candidate that already has a matching notification', async () => {
    useWorld({
      mainRows: [{ userId: 'u1', eventId: 'ev1', title: 'Knock2 Live' }],
      existingNotified: [{ userId: 'u1', entityId: 'ev1' }],
    });

    const count = await scanEventCancelled();

    expect(count).toBe(0);
    expect(ops.some((op) => op.root === 'insert')).toBe(false);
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
        data: { eventId: 'ev1' },
      }),
    ]);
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
    expect(values[0]).toMatchObject({ userId: 'u1', data: { eventId: 'ev1' } });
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
        data: { submissionId: 'sub1' },
      }),
    ]);
  });
});
