import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));

import { db } from '../../../../src/db/client';
import { adminAuditLog } from '../../../../src/db/schema/admin';
import { events } from '../../../../src/db/schema/events';
import { eventReports } from '../../../../src/db/schema/reports';
import { users } from '../../../../src/db/schema/users';
import {
  checkResolution,
  listAdminReports,
  listReportQueue,
  resolveReports,
  reviewReport,
  type ResolutionAuditRow,
} from '../../../../src/modules/admin/report-review.service';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../../../src/utils/errors';
import { decodeCursor, encodeCursor } from '../../../../src/utils/pagination';
import {
  insertsInto,
  installFakeDb,
  stepArg,
  tableOf,
  updatesOf,
  type RecordedOp,
} from '../../../helpers/fake-db';

const dialect = new PgDialect();
const ADMIN = '99999999-9999-4999-8999-999999999999';
const EVENT = '11111111-1111-4111-8111-111111111111';
const R1 = '00000000-0000-4000-8000-000000000001';
const R2 = '00000000-0000-4000-8000-000000000002';
const R3 = '00000000-0000-4000-8000-000000000003';
const REPORTER = '22222222-2222-4222-8222-222222222222';
const T0 = new Date('2026-11-01T12:00:00.000Z');
const RETRY = 'Another change was in progress; retry';

const forOf = (op: RecordedOp) => op.steps.find((s) => s.name === 'for')?.args[0];
const renderStep = (op: RecordedOp | undefined, name: string) => {
  const arg = op?.steps.find((s) => s.name === name)?.args[0];
  return dialect.sqlToQuery(arg as never);
};
const writes = (ops: RecordedOp[]) =>
  ops.filter((op) => op.root === 'update' || op.root === 'insert');
const deadlock = (verb: string) =>
  new DrizzleQueryError(verb, [], Object.assign(new Error('deadlock detected'), { code: '40P01' }));

beforeEach(() => {
  vi.clearAllMocks();
});

// --- checkResolution ---------------------------------------------------------------------------------

// Bulk calls without reportIds must carry a bound; this one admits every seeded report.
const FAR_FUTURE = '9999-12-31T23:59:59.999999Z';

describe('checkResolution', () => {
  const row = (action: string, at: Date = T0): ResolutionAuditRow => ({ action, createdAt: at });
  const before = new Date(T0.getTime() - 1);
  const after = new Date(T0.getTime() + 1);
  const ok = { ok: true };

  it('EVENT_CANCELLED needs a CANCELLED event, whatever the audit log says', () => {
    expect(checkResolution('EVENT_CANCELLED', 'CANCELLED', [], T0)).toEqual(ok);
    for (const status of ['DRAFT', 'PUBLISHED'] as const) {
      const result = checkResolution('EVENT_CANCELLED', status, [row('update_event')], T0);
      expect(result.ok).toBe(false);
    }
  });

  it('EVENT_UNPUBLISHED needs a DRAFT event', () => {
    expect(checkResolution('EVENT_UNPUBLISHED', 'DRAFT', [], T0)).toEqual(ok);
    for (const status of ['CANCELLED', 'PUBLISHED'] as const) {
      expect(checkResolution('EVENT_UNPUBLISHED', status, [row('merge_events')], T0).ok).toBe(
        false,
      );
    }
  });

  it('EVENT_UPDATED accepts an update_event or a merge_events row, in any event status', () => {
    for (const action of ['update_event', 'merge_events']) {
      for (const status of ['DRAFT', 'PUBLISHED', 'CANCELLED'] as const) {
        expect(checkResolution('EVENT_UPDATED', status, [row(action)], T0), action).toEqual(ok);
      }
    }
  });

  it('EVENT_UPDATED fails with no audit rows or only unrelated actions', () => {
    expect(checkResolution('EVENT_UPDATED', 'PUBLISHED', [], T0).ok).toBe(false);
    expect(checkResolution('EVENT_UPDATED', 'PUBLISHED', [row('delete_event')], T0).ok).toBe(false);
    expect(checkResolution('EVENT_UPDATED', 'PUBLISHED', [row('report_resolved')], T0).ok).toBe(
      false,
    );
  });

  it('EVENT_MERGED needs a merge_events row; an update_event does not count', () => {
    expect(checkResolution('EVENT_MERGED', 'PUBLISHED', [row('merge_events')], T0)).toEqual(ok);
    expect(checkResolution('EVENT_MERGED', 'PUBLISHED', [row('update_event')], T0).ok).toBe(false);
    expect(checkResolution('EVENT_MERGED', 'PUBLISHED', [], T0).ok).toBe(false);
  });

  it('the window is inclusive: created_at equal to the latest report counts, one ms earlier does not', () => {
    for (const resolution of ['EVENT_UPDATED', 'EVENT_MERGED'] as const) {
      const action = 'merge_events';
      expect(checkResolution(resolution, 'PUBLISHED', [row(action, T0)], T0)).toEqual(ok);
      expect(checkResolution(resolution, 'PUBLISHED', [row(action, after)], T0)).toEqual(ok);
      expect(checkResolution(resolution, 'PUBLISHED', [row(action, before)], T0).ok).toBe(false);
    }
    expect(
      checkResolution('EVENT_UPDATED', 'PUBLISHED', [row('update_event', before)], T0).ok,
    ).toBe(false);
  });

  it('uses any qualifying row: an old one does not hide a new one', () => {
    const rows = [row('update_event', before), row('merge_events', after)];
    expect(checkResolution('EVENT_UPDATED', 'PUBLISHED', rows, T0)).toEqual(ok);
    expect(checkResolution('EVENT_MERGED', 'PUBLISHED', rows, T0)).toEqual(ok);
  });

  it('ALREADY_FIXED needs nothing', () => {
    for (const status of ['DRAFT', 'PUBLISHED', 'CANCELLED'] as const) {
      expect(checkResolution('ALREADY_FIXED', status, [], T0)).toEqual(ok);
    }
  });

  it('a failure says why', () => {
    const result = checkResolution('EVENT_CANCELLED', 'PUBLISHED', [], T0);
    expect(result).toEqual({ ok: false, message: expect.stringContaining('cancelled') });
  });
});

// --- review ------------------------------------------------------------------------------------------

function viewRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    report: {
      id: R1,
      eventId: EVENT,
      reporterId: REPORTER,
      reason: 'WRONG_DATE_TIME',
      details: 'wrong day',
      duplicateOfEventId: null,
      eventSnapshot: { title: 'Knock2' },
      status: 'RESOLVED',
      resolution: 'ALREADY_FIXED',
      resolutionNote: 'note',
      reviewedBy: ADMIN,
      reviewedAt: T0,
      createdAt: T0,
      updatedAt: T0,
      ...overrides,
    },
    cursorAt: '2026-11-01T12:00:00.000000Z',
    liveTitle: 'Knock2 Live',
    liveSlug: 'knock2-live',
    liveStatus: 'PUBLISHED',
    liveStartsAt: new Date('2026-12-01T03:00:00.000Z'),
    liveUpdatedAt: new Date('2026-11-02T00:00:00.123Z'),
    reporterId: REPORTER,
    reporterName: 'Riley',
    reporterRole: 'USER',
    reviewerId: ADMIN,
    reviewerName: 'Boss',
  };
}

const STATS = [{ reporterId: REPORTER, open: 1, resolved: 4, dismissed: 2 }];
/** Microsecond text, the way the service selects it. */
const micros = (d: Date, extra = '000') => d.toISOString().replace('Z', `${extra}Z`);
const lockedRow = (id: string, status = 'OPEN', createdAt: string = micros(T0)) => ({
  id,
  status,
  createdAt,
});

/** Single PATCH queue to the end: actor, probe, event, locked, [audit], update, audit insert, view, stats. */
function patchQueue(opts: { audit?: unknown[]; locked?: unknown[]; status?: string } = {}) {
  return [
    [{ role: 'ADMIN' }],
    [{ eventId: EVENT }],
    [{ id: EVENT, status: opts.status ?? 'PUBLISHED' }],
    opts.locked ?? [lockedRow(R1)],
    ...(opts.audit ? [opts.audit] : []),
    [{ id: R1, reason: 'WRONG_DATE_TIME' }],
    [],
    [viewRow()],
    STATS,
  ];
}

describe('reviewReport (PATCH) statement order', () => {
  it('reads the actor first, unlocked, then the event FOR SHARE, then the reports FOR UPDATE, before any write', async () => {
    const { ops } = installFakeDb(db as never, patchQueue());

    await reviewReport(R1, ADMIN, { status: 'RESOLVED', resolution: 'ALREADY_FIXED' });

    const [actor, probe, event, reports] = ops;
    expect(tableOf(actor!)).toBe(users);
    expect(forOf(actor!)).toBeUndefined();
    expect(tableOf(probe!)).toBe(eventReports);
    expect(forOf(probe!)).toBeUndefined();
    expect(tableOf(event!)).toBe(events);
    expect(forOf(event!)).toBe('share');
    expect(tableOf(reports!)).toBe(eventReports);
    expect(forOf(reports!)).toBe('update');
    expect(renderStep(reports, 'orderBy').sql).toContain('"id"');
    expect(ops.findIndex((op) => op.root === 'update' || op.root === 'insert')).toBe(4);
    // No other statement takes a lock.
    expect(ops.filter((op) => forOf(op) !== undefined)).toEqual([event, reports]);
  });

  it('403s first when the actor is no longer an admin, touching nothing else', async () => {
    const { ops } = installFakeDb(db as never, [[{ role: 'USER' }]]);

    await expect(reviewReport(R1, ADMIN, { status: 'DISMISSED' })).rejects.toBeInstanceOf(
      ForbiddenError,
    );

    expect(ops).toHaveLength(1);
  });

  it('403s when the actor row is gone', async () => {
    installFakeDb(db as never, [[]]);
    await expect(reviewReport(R1, ADMIN, { status: 'DISMISSED' })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it('bulk starts with the same actor check', async () => {
    const { ops } = installFakeDb(db as never, [[{ role: 'PROMOTER' }]]);
    await expect(
      resolveReports(ADMIN, { eventId: EVENT, filedAtOrBefore: FAR_FUTURE, status: 'DISMISSED' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(ops).toHaveLength(1);
  });
});

describe('reviewReport (PATCH) outcomes', () => {
  it('404s for an unknown report, before locking anything', async () => {
    const { ops } = installFakeDb(db as never, [[{ role: 'ADMIN' }], []]);
    await expect(reviewReport(R1, ADMIN, { status: 'DISMISSED' })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(ops.filter((op) => forOf(op) !== undefined)).toHaveLength(0);
  });

  it('409s "already reviewed" for a report that is not OPEN, writing nothing', async () => {
    const { ops } = installFakeDb(db as never, patchQueue({ locked: [lockedRow(R1, 'RESOLVED')] }));
    const err = await reviewReport(R1, ADMIN, { status: 'DISMISSED' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).message).toMatch(/already been reviewed/);
    expect(writes(ops)).toHaveLength(0);
  });

  it('409 retry when the event is gone after the probe (a merge repointed the report)', async () => {
    const { ops } = installFakeDb(db as never, [[{ role: 'ADMIN' }], [{ eventId: EVENT }], []]);
    const err = await reviewReport(R1, ADMIN, { status: 'DISMISSED' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).message).toBe(RETRY);
    expect(writes(ops)).toHaveLength(0);
  });

  it('404s when the report disappears between the probe and its lock', async () => {
    installFakeDb(db as never, patchQueue({ locked: [] }));
    await expect(reviewReport(R1, ADMIN, { status: 'DISMISSED' })).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it('409s with the reason when the integrity check fails, writing nothing', async () => {
    const { ops } = installFakeDb(db as never, patchQueue({ status: 'PUBLISHED' }));
    const err = await reviewReport(R1, ADMIN, {
      status: 'RESOLVED',
      resolution: 'EVENT_CANCELLED',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).message).toMatch(/cancelled/);
    expect((err as ConflictError).details).toMatchObject({ reason: 'RESOLUTION_MISMATCH' });
    expect(writes(ops)).toHaveLength(0);
  });

  it('409s EVENT_UPDATED when the audit log has no qualifying row', async () => {
    const { ops } = installFakeDb(db as never, patchQueue({ audit: [] }));
    await expect(
      reviewReport(R1, ADMIN, { status: 'RESOLVED', resolution: 'EVENT_UPDATED' }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(writes(ops)).toHaveLength(0);
  });

  it('looks the audit rows up by the event as the audit target, never by details', async () => {
    const { ops } = installFakeDb(
      db as never,
      patchQueue({ audit: [{ action: 'merge_events', createdAt: new Date(T0.getTime() + 5) }] }),
    );

    await reviewReport(R1, ADMIN, { status: 'RESOLVED', resolution: 'EVENT_MERGED' });

    const auditRead = ops.find((op) => op.root === 'select' && tableOf(op) === adminAuditLog)!;
    const where = renderStep(auditRead, 'where');
    expect(where.sql).toContain('"target_type"');
    expect(where.sql).toContain('"target_id"');
    expect(where.sql).not.toContain('details');
    expect(where.params).toEqual(
      expect.arrayContaining(['event', EVENT, 'update_event', 'merge_events', micros(T0)]),
    );
  });

  it('rejects an audit row older than the report even if the query returned it', async () => {
    const early = new Date('2026-10-01T00:00:00.000Z');
    const { ops } = installFakeDb(
      db as never,
      patchQueue({ audit: [{ action: 'update_event', createdAt: early }] }),
    );
    await expect(
      reviewReport(R1, ADMIN, { status: 'RESOLVED', resolution: 'EVENT_UPDATED' }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(writes(ops)).toHaveLength(0);
  });

  it('reads the audit log only for EVENT_UPDATED and EVENT_MERGED', async () => {
    for (const [resolution, status] of [
      ['ALREADY_FIXED', 'PUBLISHED'],
      ['EVENT_CANCELLED', 'CANCELLED'],
      ['EVENT_UNPUBLISHED', 'DRAFT'],
    ] as const) {
      const { ops } = installFakeDb(db as never, patchQueue({ status }));
      await reviewReport(R1, ADMIN, { status: 'RESOLVED', resolution });
      expect(ops.some((op) => tableOf(op) === adminAuditLog && op.root === 'select')).toBe(false);
    }
  });

  it('resolves: one update with the reviewer, a server timestamp and the note; one audit row', async () => {
    const { ops } = installFakeDb(db as never, patchQueue());

    const view = await reviewReport(R1, ADMIN, {
      status: 'RESOLVED',
      resolution: 'ALREADY_FIXED',
      note: 'fixed by sync',
    });

    const update = updatesOf(ops, eventReports);
    expect(update).toHaveLength(1);
    const set = stepArg(update[0]!, 'set') as Record<string, unknown>;
    expect(set).toMatchObject({
      status: 'RESOLVED',
      resolution: 'ALREADY_FIXED',
      resolutionNote: 'fixed by sync',
      reviewedBy: ADMIN,
    });
    expect(set.reviewedAt).toBeDefined();
    // The write re-asserts OPEN on the locked ids.
    expect(renderStep(update[0], 'where').params).toEqual([R1, 'OPEN']);

    const audits = insertsInto(ops, adminAuditLog).map((op) => stepArg(op, 'values'));
    expect(audits).toEqual([
      [
        {
          adminId: ADMIN,
          action: 'report_resolved',
          targetType: 'report',
          targetId: R1,
          details: {
            eventId: EVENT,
            reason: 'WRONG_DATE_TIME',
            resolution: 'ALREADY_FIXED',
            note: 'fixed by sync',
          },
        },
      ],
    ]);
    expect(view.status).toBe('RESOLVED');
  });

  it('dismisses: resolution null, report_dismissed, a blank note stored as null, no audit read', async () => {
    const { ops } = installFakeDb(db as never, patchQueue({ status: 'PUBLISHED' }));

    await reviewReport(R1, ADMIN, { status: 'DISMISSED', note: '  ' });

    const set = stepArg(updatesOf(ops, eventReports)[0]!, 'set') as Record<string, unknown>;
    expect(set).toMatchObject({ status: 'DISMISSED', resolution: null, resolutionNote: null });
    const [audit] = insertsInto(ops, adminAuditLog).map((op) => stepArg(op, 'values')) as [
      Record<string, unknown>[],
    ];
    expect(audit[0]).toMatchObject({
      action: 'report_dismissed',
      details: { resolution: null, note: null },
    });
    expect(ops.some((op) => tableOf(op) === adminAuditLog && op.root === 'select')).toBe(false);
  });

  it('maps a deadlock victim (40P01, as drizzle wraps it) to the retryable 409', async () => {
    vi.mocked(db.transaction).mockRejectedValueOnce(deadlock('select'));
    const err = await reviewReport(R1, ADMIN, { status: 'DISMISSED' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).message).toBe(RETRY);
  });

  it('maps a deadlock in bulk too', async () => {
    vi.mocked(db.transaction).mockRejectedValueOnce(deadlock('update'));
    const err = await resolveReports(ADMIN, {
      eventId: EVENT,
      filedAtOrBefore: FAR_FUTURE,
      status: 'DISMISSED',
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).message).toBe(RETRY);
  });

  it('does not swallow other database errors', async () => {
    const boom = new Error('connection lost');
    vi.mocked(db.transaction).mockRejectedValueOnce(boom);
    await expect(
      resolveReports(ADMIN, { eventId: EVENT, filedAtOrBefore: FAR_FUTURE, status: 'DISMISSED' }),
    ).rejects.toBe(boom);
  });
});

describe('resolveReports (bulk)', () => {
  /** actor, event, locked, [audit], update, audit insert. */
  function bulkQueue(opts: { locked?: unknown[]; updated?: unknown[]; audit?: unknown[] } = {}) {
    return [
      [{ role: 'ADMIN' }],
      [{ id: EVENT, status: 'PUBLISHED' }],
      opts.locked ?? [lockedRow(R1), lockedRow(R2)],
      ...(opts.audit ? [opts.audit] : []),
      opts.updated ?? [
        { id: R1, reason: 'WRONG_DATE_TIME' },
        { id: R2, reason: 'SPAM' },
      ],
      [],
    ];
  }

  it('bounded default: OPEN reports of the event up to filedAtOrBefore, locked FOR UPDATE', async () => {
    const { ops } = installFakeDb(db as never, bulkQueue());

    const result = await resolveReports(ADMIN, {
      eventId: EVENT,
      filedAtOrBefore: FAR_FUTURE,
      status: 'DISMISSED',
      note: 'not valid',
    });

    expect(result).toEqual({ resolvedCount: 2, reportIds: [R1, R2] });
    const [actor, event, locked] = ops;
    expect(tableOf(actor!)).toBe(users);
    expect(tableOf(event!)).toBe(events);
    expect(forOf(event!)).toBe('share');
    expect(forOf(locked!)).toBe('update');
    expect(renderStep(locked, 'where').params).toEqual([EVENT, 'OPEN', FAR_FUTURE]);
  });

  it('refuses a bulk call with neither reportIds nor filedAtOrBefore, before any statement', async () => {
    const { ops } = installFakeDb(db as never, bulkQueue());

    await expect(
      resolveReports(ADMIN, { eventId: EVENT, status: 'DISMISSED' }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(ops).toHaveLength(0);
  });

  it('one audit row per changed report, in one insert, each with its own reason', async () => {
    const { ops } = installFakeDb(db as never, bulkQueue());

    await resolveReports(ADMIN, {
      eventId: EVENT,
      filedAtOrBefore: FAR_FUTURE,
      status: 'DISMISSED',
      note: 'nope',
    });

    const inserts = insertsInto(ops, adminAuditLog);
    expect(inserts).toHaveLength(1);
    expect(stepArg(inserts[0]!, 'values')).toEqual([
      {
        adminId: ADMIN,
        action: 'report_dismissed',
        targetType: 'report',
        targetId: R1,
        details: { eventId: EVENT, reason: 'WRONG_DATE_TIME', resolution: null, note: 'nope' },
      },
      {
        adminId: ADMIN,
        action: 'report_dismissed',
        targetType: 'report',
        targetId: R2,
        details: { eventId: EVENT, reason: 'SPAM', resolution: null, note: 'nope' },
      },
    ]);
  });

  it('404s when the event does not exist, locking no reports', async () => {
    const { ops } = installFakeDb(db as never, [[{ role: 'ADMIN' }], []]);
    await expect(
      resolveReports(ADMIN, { eventId: EVENT, filedAtOrBefore: FAR_FUTURE, status: 'DISMISSED' }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(ops).toHaveLength(2);
  });

  it('with no OPEN reports left: resolvedCount 0, no integrity check, no writes', async () => {
    const { ops } = installFakeDb(db as never, [
      [{ role: 'ADMIN' }],
      [{ id: EVENT, status: 'PUBLISHED' }],
      [],
    ]);
    const result = await resolveReports(ADMIN, {
      eventId: EVENT,
      filedAtOrBefore: FAR_FUTURE,
      status: 'RESOLVED',
      resolution: 'EVENT_CANCELLED',
    });
    expect(result).toEqual({ resolvedCount: 0, reportIds: [] });
    expect(writes(ops)).toHaveLength(0);
  });

  it('explicit ids: skips reports someone else already closed and counts only the changed ones', async () => {
    const { ops } = installFakeDb(
      db as never,
      bulkQueue({
        locked: [lockedRow(R1), lockedRow(R2, 'DISMISSED'), lockedRow(R3)],
        updated: [
          { id: R1, reason: 'SPAM' },
          { id: R3, reason: 'SCAM' },
        ],
      }),
    );

    const result = await resolveReports(ADMIN, {
      eventId: EVENT,
      status: 'DISMISSED',
      reportIds: [R1, R2, R3],
    });

    expect(result).toEqual({ resolvedCount: 2, reportIds: [R1, R3] });
    // The UPDATE is bound to the two OPEN ids only.
    const where = renderStep(updatesOf(ops, eventReports)[0], 'where');
    expect(where.params).toEqual([`${R1},${R3}`, 'OPEN']);
    const audits = stepArg(insertsInto(ops, adminAuditLog)[0]!, 'values') as {
      targetId: string;
    }[];
    expect(audits.map((a) => a.targetId)).toEqual([R1, R3]);
  });

  it('explicit ids: all already closed is resolvedCount 0 with no writes', async () => {
    const { ops } = installFakeDb(db as never, [
      [{ role: 'ADMIN' }],
      [{ id: EVENT, status: 'PUBLISHED' }],
      [lockedRow(R1, 'RESOLVED'), lockedRow(R2, 'DISMISSED')],
    ]);
    const result = await resolveReports(ADMIN, {
      eventId: EVENT,
      status: 'DISMISSED',
      reportIds: [R1, R2],
    });
    expect(result).toEqual({ resolvedCount: 0, reportIds: [] });
    expect(writes(ops)).toHaveLength(0);
  });

  it('a listed report of another event (or unknown) is a 400, nothing is written, the lock is scoped to the event', async () => {
    const { ops } = installFakeDb(db as never, [
      [{ role: 'ADMIN' }],
      [{ id: EVENT, status: 'PUBLISHED' }],
      [lockedRow(R1)],
    ]);
    const err = await resolveReports(ADMIN, {
      eventId: EVENT,
      status: 'DISMISSED',
      reportIds: [R1, R2],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect(writes(ops)).toHaveLength(0);
    const lock = ops[2]!;
    expect(forOf(lock)).toBe('update');
    // event_id is in the lock query, so a foreign report is never locked.
    expect(renderStep(lock, 'where').params).toEqual([EVENT, R1, R2]);
    expect(renderStep(lock, 'where').sql).toContain('"event_id"');
  });

  it('anchors the audit window to the LATEST open report, at microsecond precision', async () => {
    const earlier = new Date('2026-10-30T00:00:00.000Z');
    const { ops } = installFakeDb(
      db as never,
      bulkQueue({
        locked: [lockedRow(R1, 'OPEN', micros(T0, '123')), lockedRow(R2, 'OPEN', micros(earlier))],
        audit: [],
      }),
    );
    await expect(
      resolveReports(ADMIN, {
        eventId: EVENT,
        filedAtOrBefore: FAR_FUTURE,
        status: 'RESOLVED',
        resolution: 'EVENT_UPDATED',
      }),
    ).rejects.toBeInstanceOf(ConflictError);
    const auditRead = ops.find((op) => op.root === 'select' && tableOf(op) === adminAuditLog)!;
    expect(renderStep(auditRead, 'where').params).toContain(micros(T0, '123'));
    expect(renderStep(auditRead, 'where').params).not.toContain(micros(earlier));
    expect(writes(ops)).toHaveLength(0);
  });

  it('edit at t2 between reports at t1 and t3: bulk EVENT_UPDATED is a 409 (the edit never saw t3)', async () => {
    const t1 = new Date('2026-11-01T10:00:00.000Z');
    const t3 = new Date('2026-11-01T12:00:00.000Z');
    // The query asks for created_at >= t3 (the latest), so the t2 edit is not returned.
    const { ops } = installFakeDb(
      db as never,
      bulkQueue({
        locked: [lockedRow(R1, 'OPEN', micros(t1)), lockedRow(R2, 'OPEN', micros(t3))],
        audit: [],
      }),
    );
    await expect(
      resolveReports(ADMIN, {
        eventId: EVENT,
        filedAtOrBefore: FAR_FUTURE,
        status: 'RESOLVED',
        resolution: 'EVENT_UPDATED',
      }),
    ).rejects.toBeInstanceOf(ConflictError);
    const auditRead = ops.find((op) => op.root === 'select' && tableOf(op) === adminAuditLog)!;
    expect(renderStep(auditRead, 'where').params).toContain(micros(t3));
    expect(writes(ops)).toHaveLength(0);
  });

  describe('filedAtOrBefore (the default path is bounded by what the admin saw)', () => {
    it('adds the bound to the lock query at microsecond precision', async () => {
      const { ops } = installFakeDb(db as never, bulkQueue());
      await resolveReports(ADMIN, {
        eventId: EVENT,
        status: 'DISMISSED',
        filedAtOrBefore: '2026-11-01T12:00:00.123456Z',
      });
      const where = renderStep(ops[2], 'where');
      expect(where.params).toEqual([EVENT, 'OPEN', '2026-11-01T12:00:00.123456Z']);
      expect(where.sql).toContain('<=');
      expect(where.sql).not.toContain('date_trunc');
    });

    it('a millisecond bound compares against the millisecond-truncated column, covering the whole ms', async () => {
      const { ops } = installFakeDb(db as never, bulkQueue());
      await resolveReports(ADMIN, {
        eventId: EVENT,
        status: 'DISMISSED',
        filedAtOrBefore: '2026-11-01T12:00:00.123Z',
      });
      expect(renderStep(ops[2], 'where').sql).toContain("date_trunc('milliseconds'");
    });

    it('is ignored when reportIds is given', async () => {
      const { ops } = installFakeDb(db as never, bulkQueue());
      await resolveReports(ADMIN, {
        eventId: EVENT,
        status: 'DISMISSED',
        reportIds: [R1, R2],
        filedAtOrBefore: '2026-11-01T12:00:00.123456Z',
      });
      expect(renderStep(ops[2], 'where').params).toEqual([EVENT, R1, R2]);
    });
  });

  describe('audit chunking', () => {
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        reason: 'SPAM',
      }));
    const run = async (n: number) => {
      const rows = many(n);
      const { ops } = installFakeDb(db as never, [
        [{ role: 'ADMIN' }],
        [{ id: EVENT, status: 'PUBLISHED' }],
        rows.map((r) => lockedRow(r.id)),
        rows,
        [],
        [],
        [],
      ]);
      const result = await resolveReports(ADMIN, {
        eventId: EVENT,
        status: 'DISMISSED',
        filedAtOrBefore: '2026-11-01T12:00:00.000Z',
      });
      const sizes = insertsInto(ops, adminAuditLog).map(
        (op) => (stepArg(op, 'values') as unknown[]).length,
      );
      return { result, sizes, ops };
    };

    it('1000 reports: one insert', async () => {
      const { result, sizes } = await run(1000);
      expect(result.resolvedCount).toBe(1000);
      expect(sizes).toEqual([1000]);
    });

    it('1001 reports: a second insert of one row; 2500 gives 1000, 1000, 500', async () => {
      expect((await run(1001)).sizes).toEqual([1000, 1]);
      expect((await run(2500)).sizes).toEqual([1000, 1000, 500]);
    });

    it('the UPDATE binds one parameter for the ids, however many', async () => {
      const { ops } = await run(2500);
      const params = renderStep(updatesOf(ops, eventReports)[0], 'where').params;
      expect(params).toHaveLength(2);
      expect(String(params[0]).split(',')).toHaveLength(2500);
    });
  });

  it('resolves with EVENT_UPDATED when an edit after the earliest report exists', async () => {
    installFakeDb(
      db as never,
      bulkQueue({ audit: [{ action: 'update_event', createdAt: new Date(T0.getTime() + 1) }] }),
    );
    const result = await resolveReports(ADMIN, {
      eventId: EVENT,
      filedAtOrBefore: FAR_FUTURE,
      status: 'RESOLVED',
      resolution: 'EVENT_UPDATED',
    });
    expect(result.resolvedCount).toBe(2);
  });

  it('throws loudly if the update changes a different number of rows than were locked', async () => {
    installFakeDb(db as never, bulkQueue({ updated: [{ id: R1, reason: 'SPAM' }] }));
    await expect(
      resolveReports(ADMIN, { eventId: EVENT, filedAtOrBefore: FAR_FUTURE, status: 'DISMISSED' }),
    ).rejects.toThrow(/different set of rows/);
  });
});

// --- views and cursors -------------------------------------------------------------------------------

describe('AdminReportView', () => {
  it('carries the live event (updatedAt as a Date: millisecond ISO on the wire), the snapshot, reporter stats and the note', async () => {
    installFakeDb(db as never, patchQueue());
    const view = await reviewReport(R1, ADMIN, { status: 'RESOLVED', resolution: 'ALREADY_FIXED' });

    expect(view.event).toEqual({
      id: EVENT,
      title: 'Knock2 Live',
      slug: 'knock2-live',
      status: 'PUBLISHED',
      startsAt: new Date('2026-12-01T03:00:00.000Z'),
      updatedAt: new Date('2026-11-02T00:00:00.123Z'),
    });
    expect(JSON.parse(JSON.stringify(view)).event.updatedAt).toBe('2026-11-02T00:00:00.123Z');
    expect(view.eventSnapshot).toEqual({ title: 'Knock2' });
    expect(view.reporter).toEqual({
      id: REPORTER,
      displayName: 'Riley',
      role: 'USER',
      stats: { open: 1, resolved: 4, dismissed: 2 },
    });
    expect(view.resolutionNote).toBe('note');
    expect(view.reviewedBy).toEqual({ id: ADMIN, displayName: 'Boss' });
  });

  it('reviewedBy is null for an open report; stats default to zeros if the tally lacks the reporter', async () => {
    installFakeDb(db as never, [
      [
        {
          ...viewRow({ status: 'OPEN', resolution: null, reviewedAt: null, reviewedBy: null }),
          reviewerId: null,
          reviewerName: null,
        },
      ],
      [],
    ]);
    const { data } = await listAdminReports({});
    expect(data[0]!.reviewedBy).toBeNull();
    expect(data[0]!.reporter.stats).toEqual({ open: 0, resolved: 0, dismissed: 0 });
  });
});

describe('listAdminReports', () => {
  const rows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      ...viewRow({ id: `00000000-0000-4000-8000-00000000000${i + 1}` }),
      cursorAt: `2026-11-01T12:00:00.12345${i}Z`,
    }));

  it('uses two queries: the page, then the stats for every reporter on it', async () => {
    const { ops } = installFakeDb(db as never, [rows(2), STATS]);
    const result = await listAdminReports({ limit: 5 });
    expect(ops).toHaveLength(2);
    expect(result.data).toHaveLength(2);
    expect(result.cursor).toBeNull();
    expect(renderStep(ops[1], 'where').params).toEqual([REPORTER]);
  });

  it('applies the filters and orders newest first', async () => {
    const { ops } = installFakeDb(db as never, [[], []]);
    await listAdminReports({
      eventId: EVENT,
      reporterId: REPORTER,
      status: 'OPEN',
      reason: 'SPAM',
    });
    expect(renderStep(ops[0], 'where').params).toEqual([EVENT, REPORTER, 'OPEN', 'SPAM']);
    const order = ops[0]!.steps.find((s) => s.name === 'orderBy')!.args;
    expect(order.map((o) => dialect.sqlToQuery(o as never).sql)).toEqual([
      '"event_reports"."created_at" desc',
      '"event_reports"."id" desc',
    ]);
  });

  it('pages with a microsecond-exact cursor taken from the SQL text, not from a JS Date', async () => {
    installFakeDb(db as never, [rows(3), STATS]);
    const first = await listAdminReports({ limit: 2 });
    expect(first.data).toHaveLength(2);
    expect(decodeCursor(first.cursor!)).toEqual({
      createdAt: '2026-11-01T12:00:00.123451Z',
      id: R2,
    });

    const { ops } = installFakeDb(db as never, [[], []]);
    await listAdminReports({ cursor: first.cursor! });
    const where = renderStep(ops[0], 'where');
    expect(where.sql).toContain('<');
    expect(where.params).toEqual(['2026-11-01T12:00:00.123451Z', R2]);
  });

  it('asks for limit + 1 rows to know whether another page exists', async () => {
    const { ops } = installFakeDb(db as never, [[], []]);
    await listAdminReports({ limit: 7 });
    expect(stepArg(ops[0]!, 'limit')).toBe(8);
  });

  it.each([
    'not-a-cursor',
    encodeCursor({ createdAt: '0000-01-01T00:00:00.000Z', id: R1 }),
    encodeCursor({ createdAt: '2026-11-01T00:00:00.000Z', id: 'x' }),
  ])('rejects a bad cursor with a 400 before querying (%s)', async (cursor) => {
    const { ops } = installFakeDb(db as never, [[], []]);
    await expect(listAdminReports({ cursor })).rejects.toBeInstanceOf(ValidationError);
    expect(ops).toHaveLength(0);
  });
});

describe('listReportQueue', () => {
  const queueRow = (overrides: Record<string, unknown> = {}) => ({
    eventId: EVENT,
    title: 'Knock2',
    slug: 'knock2',
    status: 'PUBLISHED',
    startsAt: new Date('2026-12-01T03:00:00.000Z'),
    primarySource: 'COMMUNITY',
    venueId: 'v1',
    venueName: 'Mirage',
    venueCity: 'Denver',
    openCount: 4,
    distinctReporters: 3,
    severe: true,
    oldestAt: '2026-11-01T12:00:00.123456Z',
    latestAt: '2026-11-03T08:30:00.000001Z',
    reasons: { WRONG_DATE_TIME: 3, SPAM: 1, SCAM: 0 },
    ...overrides,
  });

  it('maps the grouped row: counts, nonzero reasonCounts, ISO timestamps, venue', async () => {
    const { ops } = installFakeDb(db as never, [[queueRow()], []]);
    const result = await listReportQueue({});

    expect(ops).toHaveLength(2);
    expect(result.cursor).toBeNull();
    expect(result.data).toEqual([
      {
        event: {
          id: EVENT,
          title: 'Knock2',
          slug: 'knock2',
          status: 'PUBLISHED',
          startsAt: '2026-12-01T03:00:00.000Z',
          primarySource: 'COMMUNITY',
          venue: { id: 'v1', name: 'Mirage', city: 'Denver' },
        },
        openCount: 4,
        distinctReporters: 3,
        reasonCounts: { WRONG_DATE_TIME: 3, SPAM: 1 },
        severe: true,
        oldestOpenAt: '2026-11-01T12:00:00.123Z',
        latestOpenAt: '2026-11-03T08:30:00.000Z',
        submitters: [],
      },
    ]);
  });

  it('a null venue stays null', async () => {
    installFakeDb(db as never, [
      [queueRow({ venueId: null, venueName: null, venueCity: null })],
      [],
    ]);
    const { data } = await listReportQueue({});
    expect(data[0]!.event.venue).toBeNull();
  });

  it('groups only OPEN reports, ordered ascending, and skips the submitter query for an empty page', async () => {
    const { ops } = installFakeDb(db as never, [[], []]);
    await listReportQueue({});
    expect(renderStep(ops[0], 'where').params).toEqual(['OPEN']);
    const order = renderStep(ops[0], 'orderBy');
    expect(order.sql).toContain('min(');
    expect(order.sql).not.toContain('desc');
    expect(ops).toHaveLength(1);
  });

  it('the reason filter is a HAVING on that reason; severe=true/false a HAVING on the severe reasons', async () => {
    const reason = installFakeDb(db as never, [[], []]);
    await listReportQueue({ reason: 'SCAM' });
    const byReason = renderStep(reason.ops[0], 'having');
    expect(byReason.sql).toContain('filter (where');
    expect(byReason.sql).toContain('> 0');
    expect(byReason.params).toEqual(['SCAM']);

    const yes = installFakeDb(db as never, [[], []]);
    await listReportQueue({ severe: true });
    const severe = renderStep(yes.ops[0], 'having');
    expect(severe.sql).toContain('bool_or');
    expect(severe.sql).not.toContain('not ');
    expect(severe.params).toEqual(['SPAM', 'SCAM', 'INAPPROPRIATE']);

    const no = installFakeDb(db as never, [[], []]);
    await listReportQueue({ severe: false });
    expect(renderStep(no.ops[0], 'having').sql).toContain('not bool_or');
  });

  it('no filter and no cursor means no HAVING', async () => {
    const { ops } = installFakeDb(db as never, [[], []]);
    await listReportQueue({});
    expect(ops[0]!.steps.some((s) => s.name === 'having' && s.args[0] !== undefined)).toBe(false);
  });

  it('pages by (oldest open report, event id) ascending with a microsecond-exact cursor', async () => {
    const second = '33333333-3333-4333-8333-333333333333';
    installFakeDb(db as never, [
      [
        queueRow({ eventId: EVENT, oldestAt: '2026-11-01T12:00:00.000001Z' }),
        queueRow({ eventId: second, oldestAt: '2026-11-01T12:00:00.000002Z' }),
        queueRow({ eventId: '44444444-4444-4444-8444-444444444444' }),
      ],
      [],
    ]);
    const page = await listReportQueue({ limit: 2 });
    expect(page.data).toHaveLength(2);
    expect(decodeCursor(page.cursor!)).toEqual({
      oldestOpenAt: '2026-11-01T12:00:00.000002Z',
      id: second,
    });

    const { ops } = installFakeDb(db as never, [[], []]);
    await listReportQueue({ cursor: page.cursor! });
    const having = renderStep(ops[0], 'having');
    expect(having.sql).toContain('>');
    expect(having.params).toEqual(['2026-11-01T12:00:00.000002Z', second]);
  });

  it('asks for limit + 1 groups', async () => {
    const { ops } = installFakeDb(db as never, [[], []]);
    await listReportQueue({ limit: 3 });
    expect(stepArg(ops[0]!, 'limit')).toBe(4);
  });

  it('adds the submitters of the page with one more query, deduped per event, in submission order', async () => {
    const { ops } = installFakeDb(db as never, [
      [queueRow()],
      [
        { eventId: EVENT, userId: 'u1', displayName: 'Alex', role: 'PROMOTER' },
        { eventId: EVENT, userId: 'u2', displayName: 'Sam', role: 'USER' },
        { eventId: EVENT, userId: 'u1', displayName: 'Alex', role: 'PROMOTER' },
      ],
    ]);
    const { data } = await listReportQueue({});
    expect(ops).toHaveLength(2);
    expect(data[0]!.submitters).toEqual([
      { id: 'u1', displayName: 'Alex', role: 'PROMOTER' },
      { id: 'u2', displayName: 'Sam', role: 'USER' },
    ]);
    expect(renderStep(ops[1], 'where').params).toEqual([EVENT, 'COMMUNITY']);
  });

  it.each([
    'not-a-cursor',
    encodeCursor({ createdAt: '2026-11-01T00:00:00.000Z', id: EVENT }), // wrong field name
    encodeCursor({ oldestOpenAt: '0000-06-01T00:00:00.000Z', id: EVENT }), // year 0
  ])('rejects a bad cursor with a 400 before querying (%s)', async (cursor) => {
    const { ops } = installFakeDb(db as never, [[], []]);
    await expect(listReportQueue({ cursor })).rejects.toBeInstanceOf(ValidationError);
    expect(ops).toHaveLength(0);
  });
});
