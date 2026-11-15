import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('../../../../src/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { db } from '../../../../src/db/client';
import { events } from '../../../../src/db/schema/events';
import { eventReports } from '../../../../src/db/schema/reports';
import {
  MAX_OPEN_REPORTS_PER_USER,
  MAX_REPORTS_PER_DAY,
  createReport,
  listMyReports,
} from '../../../../src/modules/reports/report.service';
import type { CreateReportBody } from '../../../../src/modules/reports/report.validation';
import {
  ConflictError,
  NotFoundError,
  RateLimitedError,
  UnauthorizedError,
  ValidationError,
} from '../../../../src/utils/errors';
import { logger } from '../../../../src/utils/logger';
import { decodeCursor, encodeCursor } from '../../../../src/utils/pagination';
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
const USER = 'user-1';
const EVENT_ID = '11111111-1111-4111-8111-111111111111';
const DUP_ID = '22222222-2222-4222-8222-222222222222';
const VENUE_ID = '33333333-3333-4333-8333-333333333333';
const REPORT_ID = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-11-12T12:00:00.000Z');
const UPDATED_AT = new Date('2026-11-01T08:30:00.123Z');
const STARTS_AT = new Date('2026-12-05T03:00:00.000Z');

function eventRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: EVENT_ID,
    title: 'Knock2 at Brooklyn Mirage',
    slug: 'knock2-mirage',
    startsAt: STARTS_AT,
    status: 'PUBLISHED',
    venueId: VENUE_ID,
    venueName: 'Brooklyn Mirage',
    updatedAt: UPDATED_AT,
    ...overrides,
  };
}

interface World {
  event?: Record<string, unknown> | null;
  dup?: Record<string, unknown> | null;
  open?: number;
  recent?: number;
  existingOpenId?: string | null;
}

function world(w: World): OpResolver {
  return (op) => {
    if (op.root === 'insert' && tableOf(op) === eventReports) {
      const values = stepArg(op, 'values') as Record<string, unknown>;
      return [
        {
          id: REPORT_ID,
          status: 'OPEN',
          resolution: null,
          reviewedAt: null,
          createdAt: NOW,
          ...values,
        },
      ];
    }
    if (op.root !== 'select') return undefined;
    const table = tableOf(op);
    const keys = selectedKeys(op);
    if (table === events) {
      if (keys.includes('venueName')) {
        return w.event === undefined ? [eventRow()] : w.event ? [w.event] : [];
      }
      return w.dup ? [w.dup] : [];
    }
    if (table === eventReports) {
      if (keys.includes('open')) return [{ open: w.open ?? 0 }];
      if (keys.includes('recent')) return [{ recent: w.recent ?? 0 }];
      return w.existingOpenId ? [{ id: w.existingOpenId }] : [];
    }
    return undefined;
  };
}

let ops: RecordedOp[] = [];

function useWorld(w: World = {}, override?: OpResolver): void {
  const base = world(w);
  ops = installFakeDb(db as never, [], (op) => override?.(op) ?? base(op)).ops;
}

function body(overrides: Partial<CreateReportBody> = {}): CreateReportBody {
  return { reason: 'WRONG_DATE_TIME', ...overrides };
}

function insertedValues(): Record<string, unknown> {
  return stepArg(insertsInto(ops, eventReports)[0]!, 'values') as Record<string, unknown>;
}

const wrap = (cause: object) =>
  new DrizzleQueryError('insert', [], Object.assign(new Error('pg'), cause));

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createReport', () => {
  it('stores the report with a snapshot of the event as it was, and returns the reporter view', async () => {
    useWorld();

    const view = await createReport(USER, EVENT_ID, body({ details: 'Doors are at 9, not 8' }));

    expect(insertedValues()).toEqual({
      eventId: EVENT_ID,
      reporterId: USER,
      reason: 'WRONG_DATE_TIME',
      details: 'Doors are at 9, not 8',
      duplicateOfEventId: null,
      eventSnapshot: {
        title: 'Knock2 at Brooklyn Mirage',
        startsAt: '2026-12-05T03:00:00.000Z',
        status: 'PUBLISHED',
        venueId: VENUE_ID,
        venueName: 'Brooklyn Mirage',
        updatedAt: '2026-11-01T08:30:00.123Z',
      },
    });
    expect(view).toEqual({
      id: REPORT_ID,
      eventId: EVENT_ID,
      event: { id: EVENT_ID, title: 'Knock2 at Brooklyn Mirage', slug: 'knock2-mirage' },
      reason: 'WRONG_DATE_TIME',
      details: 'Doors are at 9, not 8',
      duplicateOfEventId: null,
      status: 'OPEN',
      resolution: null,
      createdAt: NOW,
      reviewedAt: null,
    });
    expect(view).not.toHaveProperty('reporterId');
    expect(view).not.toHaveProperty('resolutionNote');
  });

  it('snapshots a null venue as nulls', async () => {
    useWorld({ event: eventRow({ venueId: null, venueName: null }) });

    await createReport(USER, EVENT_ID, body());

    expect(insertedValues().eventSnapshot).toMatchObject({ venueId: null, venueName: null });
  });

  it('stores missing details as null and passes details through untouched otherwise', async () => {
    useWorld();
    await createReport(USER, EVENT_ID, body());
    expect(insertedValues().details).toBeNull();

    const hostile = "x'); DROP TABLE events;-- <script>";
    useWorld();
    await createReport(USER, EVENT_ID, body({ details: hostile }));
    expect(insertedValues().details).toBe(hostile);
  });

  it('stores a blank-after-trim details string as null for non-OTHER reasons', async () => {
    useWorld();
    await createReport(USER, EVENT_ID, body({ details: '' }));
    expect(insertedValues().details).toBeNull();
  });

  it('404s for a missing event, inserting nothing', async () => {
    useWorld({ event: null });

    await expect(createReport(USER, EVENT_ID, body())).rejects.toBeInstanceOf(NotFoundError);
    expect(insertsInto(ops, eventReports)).toHaveLength(0);
  });

  it('404s for a DRAFT event exactly as for a missing one', async () => {
    useWorld({ event: eventRow({ status: 'DRAFT' }) });
    const draft = await createReport(USER, EVENT_ID, body()).catch((e: unknown) => e);
    const draftOps = ops;
    useWorld({ event: null });
    const missing = await createReport(USER, EVENT_ID, body()).catch((e: unknown) => e);

    expect(draft).toBeInstanceOf(NotFoundError);
    expect((draft as Error).message).toBe((missing as Error).message);
    expect(insertsInto(draftOps, eventReports)).toHaveLength(0);
  });

  it('reports every non-DRAFT status as reportable', async () => {
    for (const status of ['PUBLISHED', 'CANCELLED', 'POSTPONED', 'COMPLETED']) {
      useWorld({ event: eventRow({ status }) });
      await expect(createReport(USER, EVENT_ID, body())).resolves.toMatchObject({ id: REPORT_ID });
    }
  });

  describe('duplicate target', () => {
    const dupBody = body({ reason: 'DUPLICATE', duplicateOfEventId: DUP_ID });

    it('stores a live duplicate target', async () => {
      useWorld({ dup: { id: DUP_ID, status: 'PUBLISHED' } });

      const view = await createReport(USER, EVENT_ID, dupBody);

      expect(insertedValues().duplicateOfEventId).toBe(DUP_ID);
      expect(view.duplicateOfEventId).toBe(DUP_ID);
    });

    it('rejects a missing target as invalid', async () => {
      useWorld({ dup: null });

      const err = await createReport(USER, EVENT_ID, dupBody).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).details).toEqual({ field: 'duplicateOfEventId' });
      expect(insertsInto(ops, eventReports)).toHaveLength(0);
    });

    it('rejects a DRAFT target as invalid, never confirming it exists', async () => {
      useWorld({ dup: { id: DUP_ID, status: 'DRAFT' } });
      const draft = await createReport(USER, EVENT_ID, dupBody).catch((e: unknown) => e);
      const draftOps = ops;
      useWorld({ dup: null });
      const missing = await createReport(USER, EVENT_ID, dupBody).catch((e: unknown) => e);

      expect(draft).toBeInstanceOf(ValidationError);
      expect((draft as Error).message).toBe((missing as Error).message);
      expect((draft as Error).message.toLowerCase()).not.toContain('draft');
      expect(insertsInto(draftOps, eventReports)).toHaveLength(0);
    });

    it('rejects a target equal to the reported event', async () => {
      useWorld();

      await expect(
        createReport(USER, EVENT_ID, body({ reason: 'DUPLICATE', duplicateOfEventId: EVENT_ID })),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(insertsInto(ops, eventReports)).toHaveLength(0);
    });
  });

  describe('caps', () => {
    it('409s at 10 open reports and logs the hit at info with the user id', async () => {
      useWorld({ open: MAX_OPEN_REPORTS_PER_USER });

      await expect(createReport(USER, EVENT_ID, body())).rejects.toBeInstanceOf(ConflictError);

      expect(insertsInto(ops, eventReports)).toHaveLength(0);
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ userId: USER }),
        expect.any(String),
      );
    });

    it('allows the tenth open report', async () => {
      useWorld({ open: MAX_OPEN_REPORTS_PER_USER - 1 });
      await expect(createReport(USER, EVENT_ID, body())).resolves.toMatchObject({ id: REPORT_ID });
    });

    it('429s at 20 reports in 24 hours and logs the hit at info with the user id', async () => {
      useWorld({ recent: MAX_REPORTS_PER_DAY });

      await expect(createReport(USER, EVENT_ID, body())).rejects.toBeInstanceOf(RateLimitedError);

      expect(insertsInto(ops, eventReports)).toHaveLength(0);
      expect(logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ userId: USER }),
        expect.any(String),
      );
    });

    it('allows the twentieth report in the window', async () => {
      useWorld({ recent: MAX_REPORTS_PER_DAY - 1 });
      await expect(createReport(USER, EVENT_ID, body())).resolves.toMatchObject({ id: REPORT_ID });
    });

    it('binds a JS-computed now-24h cutoff for the daily count, and the reporter id for both counts', async () => {
      useWorld();

      await createReport(USER, EVENT_ID, body());

      const counts = ops.filter((op) => op.root === 'select' && tableOf(op) === eventReports);
      const open = counts.find((op) => selectedKeys(op).includes('open'))!;
      const recent = counts.find((op) => selectedKeys(op).includes('recent'))!;

      expect(whereOf(open, dialect).params).toEqual([USER, 'OPEN']);

      const recentWhere = whereOf(recent, dialect);
      expect(recentWhere.sql).toContain('>=');
      const normalized = recentWhere.params.map((p) => (p instanceof Date ? p.toISOString() : p));
      expect(normalized).toEqual([USER, '2026-11-11T12:00:00.000Z']);
    });

    it('checks the open cap before the daily cap', async () => {
      useWorld({ open: MAX_OPEN_REPORTS_PER_USER, recent: MAX_REPORTS_PER_DAY });
      await expect(createReport(USER, EVENT_ID, body())).rejects.toBeInstanceOf(ConflictError);
    });
  });

  describe('existing open report on this event', () => {
    it('409s with the existing report id', async () => {
      useWorld({ existingOpenId: 'existing-1' });

      const err = await createReport(USER, EVENT_ID, body()).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toEqual({ reportId: 'existing-1' });
      expect(insertsInto(ops, eventReports)).toHaveLength(0);
    });
  });

  describe('write errors (mapped after the transaction has rolled back)', () => {
    function failInsert(err: unknown, w: World = {}, afterFailure?: OpResolver): void {
      const base = world(w);
      let failed = false;
      useWorld(w, (op) => {
        if (op.root === 'insert') {
          failed = true;
          throw err;
        }
        return failed ? afterFailure?.(op) : base(op);
      });
    }

    it('maps the partial-unique race to 409 and returns the winning report id', async () => {
      failInsert(
        wrap({ code: '23505', constraint: 'uq_event_reports_open_per_reporter' }),
        {},
        (op) => (op.root === 'select' ? [{ id: 'winner-1' }] : undefined),
      );

      const err = await createReport(USER, EVENT_ID, body()).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toEqual({ reportId: 'winner-1' });
    });

    it('still 409s when the winner is already gone by the time we look', async () => {
      failInsert(
        wrap({ code: '23505', constraint: 'uq_event_reports_open_per_reporter' }),
        {},
        () => [],
      );

      const err = await createReport(USER, EVENT_ID, body()).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toBeUndefined();
    });

    it('does not remap a 23505 on any other constraint', async () => {
      const original = wrap({ code: '23505', constraint: 'some_other_unique' });
      failInsert(original);
      await expect(createReport(USER, EVENT_ID, body())).rejects.toBe(original);
    });

    it('maps a 23503 on the event_id FK (event merged away mid-request) to 404', async () => {
      failInsert(wrap({ code: '23503', constraint: 'event_reports_event_id_events_id_fk' }));
      await expect(createReport(USER, EVENT_ID, body())).rejects.toBeInstanceOf(NotFoundError);
    });

    it("maps a 23503 on the duplicate_of_event_id FK to the pre-check's 400, not a 404", async () => {
      const dupBody = body({ reason: 'DUPLICATE', duplicateOfEventId: DUP_ID });
      useWorld({ dup: null });
      const precheck = await createReport(USER, EVENT_ID, dupBody).catch((e: unknown) => e);

      failInsert(
        wrap({ code: '23503', constraint: 'event_reports_duplicate_of_event_id_events_id_fk' }),
        { dup: { id: DUP_ID, status: 'PUBLISHED' } },
      );
      const late = await createReport(USER, EVENT_ID, dupBody).catch((e: unknown) => e);

      expect(late).toBeInstanceOf(ValidationError);
      expect((late as ValidationError).message).toBe((precheck as ValidationError).message);
      expect((late as ValidationError).details).toEqual({ field: 'duplicateOfEventId' });
    });

    it('maps a 23503 on the reporter FK (account deleted, token still live) to 401', async () => {
      failInsert(wrap({ code: '23503', constraint: 'event_reports_reporter_id_users_id_fk' }));
      await expect(createReport(USER, EVENT_ID, body())).rejects.toBeInstanceOf(UnauthorizedError);
    });

    it('does not remap a 23503 on an unrelated FK', async () => {
      const original = wrap({ code: '23503', constraint: 'some_other_fk' });
      failInsert(original);
      await expect(createReport(USER, EVENT_ID, body())).rejects.toBe(original);
    });

    it('maps a deadlock victim (40P01) to a retryable 409', async () => {
      failInsert(wrap({ code: '40P01' }));

      const err = await createReport(USER, EVENT_ID, body()).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as Error).message).toContain('retry');
    });

    it('does not remap a 23503 that carries no constraint name', async () => {
      const original = wrap({ code: '23503' });
      failInsert(original);
      await expect(createReport(USER, EVENT_ID, body())).rejects.toBe(original);
    });

    it('passes through errors that are not Postgres errors', async () => {
      const original = new Error('boom');
      failInsert(original);
      await expect(createReport(USER, EVENT_ID, body())).rejects.toBe(original);
    });
  });
});

describe('listMyReports', () => {
  const baseReport = {
    id: REPORT_ID,
    eventId: EVENT_ID,
    reason: 'SPAM',
    details: null,
    duplicateOfEventId: null,
    status: 'RESOLVED',
    resolution: 'EVENT_UNPUBLISHED',
    resolutionNote: 'internal note',
    reporterId: USER,
    reviewedBy: 'admin-1',
    eventSnapshot: { title: 'Snapshot title' },
    createdAt: new Date('2026-11-10T00:00:00.000Z'),
    reviewedAt: new Date('2026-11-11T00:00:00.000Z'),
  };

  function listRow(
    report: Record<string, unknown> = {},
    live: Record<string, unknown> = {},
  ): Record<string, unknown> {
    return {
      report: { ...baseReport, ...report },
      liveSlug: 'live-slug',
      liveStatus: 'PUBLISHED',
      liveTitle: 'Live title',
      ...live,
    };
  }

  function useList(rows: unknown[]): void {
    ops = installFakeDb(db as never, [rows]).ops;
  }

  it("lists the caller's reports with the snapshot title and no admin-only fields", async () => {
    useList([listRow()]);

    const result = await listMyReports(USER, {});

    const where = whereOf(ops[0], dialect);
    expect(where.sql).toContain('"event_reports"."reporter_id" =');
    expect(where.params).toEqual([USER]);
    expect(result.data).toEqual([
      {
        id: REPORT_ID,
        eventId: EVENT_ID,
        event: { id: EVENT_ID, title: 'Snapshot title', slug: 'live-slug' },
        reason: 'SPAM',
        details: null,
        duplicateOfEventId: null,
        status: 'RESOLVED',
        resolution: 'EVENT_UNPUBLISHED',
        createdAt: new Date('2026-11-10T00:00:00.000Z'),
        reviewedAt: new Date('2026-11-11T00:00:00.000Z'),
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('internal note');
    expect(JSON.stringify(result)).not.toContain('admin-1');
    expect(result.cursor).toBeNull();
  });

  it('selects explicit columns that exclude the admin-only resolution_note and reviewed_by', async () => {
    useList([listRow()]);

    await listMyReports(USER, {});

    const projection = ops[0]!.steps[0]!.args[0] as { report: Record<string, unknown> };
    expect(Object.keys(projection.report).sort()).toEqual(
      [
        'createdAt',
        'details',
        'duplicateOfEventId',
        'eventId',
        'eventSnapshot',
        'id',
        'reason',
        'resolution',
        'reviewedAt',
        'status',
      ].sort(),
    );
    expect(projection.report).not.toHaveProperty('resolutionNote');
    expect(projection.report).not.toHaveProperty('reviewedBy');
  });

  it('hides the slug when the live event is now a DRAFT', async () => {
    useList([listRow({}, { liveStatus: 'DRAFT' })]);

    const result = await listMyReports(USER, {});

    expect(result.data[0]?.event.slug).toBeNull();
  });

  it('falls back to the live title when the snapshot has no usable title', async () => {
    useList([listRow({ eventSnapshot: {} })]);

    const result = await listMyReports(USER, {});

    expect(result.data[0]?.event.title).toBe('Live title');
  });

  it('filters by eventId and status', async () => {
    useList([]);

    await listMyReports(USER, { eventId: EVENT_ID, status: 'OPEN' });

    expect(whereOf(ops[0], dialect).params).toEqual([USER, EVENT_ID, 'OPEN']);
  });

  it('pages with a (createdAt, id) cursor, descending', async () => {
    useList([listRow(), listRow({ id: 'r-2' }), listRow({ id: 'r-3' })]);

    const first = await listMyReports(USER, { limit: 2 });

    expect(first.data).toHaveLength(2);
    expect(decodeCursor(first.cursor!)).toEqual({
      createdAt: '2026-11-10T00:00:00.000Z',
      id: 'r-2',
    });

    useList([]);
    const cursor = encodeCursor({
      createdAt: '2026-11-10T00:00:00.000Z',
      id: '55555555-5555-4555-8555-555555555555',
    });
    await listMyReports(USER, { cursor });
    const where = whereOf(ops[0], dialect);
    expect(where.sql).toContain('::timestamptz');
    expect(where.params).toContain('2026-11-10T00:00:00.000Z');
  });

  it('rejects a malformed cursor before querying', async () => {
    useList([]);
    await expect(listMyReports(USER, { cursor: 'garbage' })).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(ops).toHaveLength(0);
  });
});
