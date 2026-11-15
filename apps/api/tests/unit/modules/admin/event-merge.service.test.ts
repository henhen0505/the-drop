import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { PgColumn } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('../../../../src/dedup/lock', () => ({ acquireDedupLock: vi.fn() }));

import { db } from '../../../../src/db/client';
import { adminAuditLog } from '../../../../src/db/schema/admin';
import { eventMatchCandidates } from '../../../../src/db/schema/dedup';
import {
  eventExternalIds,
  eventSources,
  incomingEvents,
} from '../../../../src/db/schema/event-sources';
import { eventArtists, eventGenres, events } from '../../../../src/db/schema/events';
import { eventReports } from '../../../../src/db/schema/reports';
import { communitySubmissions } from '../../../../src/db/schema/submissions';
import { ticketLinks } from '../../../../src/db/schema/ticket-links';
import { userEventStates } from '../../../../src/db/schema/user-event-states';
import { acquireDedupLock } from '../../../../src/dedup/lock';
import { MERGEABLE_EVENT_FIELDS } from '../../../../src/modules/admin/admin-event.validation';
import { mergeEvents } from '../../../../src/modules/admin/event-merge.service';
import { ConflictError, NotFoundError, ValidationError } from '../../../../src/utils/errors';
import {
  installFakeDb,
  selectedKeys,
  stepArg,
  tableOf,
  whereOf,
  type OpResolver,
  type RecordedOp,
} from '../../../helpers/fake-db';

const dialect = new PgDialect();
const ADMIN = 'admin-1';
const KEEP = '11111111-1111-4111-8111-111111111111';
const MERGE = '22222222-2222-4222-8222-222222222222';
const A1 = '00000000-0000-4000-8000-0000000000a1';
const A2 = '00000000-0000-4000-8000-0000000000a2';
const A3 = '00000000-0000-4000-8000-0000000000a3';
const G1 = '00000000-0000-4000-8000-0000000000b1';

function eventRow(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    title: id === KEEP ? 'Knock2 at Brooklyn Mirage' : 'KNOCK2 -- NYC',
    slug: id === KEEP ? 'knock2-mirage' : 'knock2-nyc',
    description: id === KEEP ? null : 'Bass all night.',
    imageUrl: null,
    startsAt: new Date('2026-10-17T22:00:00Z'),
    endsAt: null,
    timezone: 'America/New_York',
    venueId: null,
    status: 'PUBLISHED',
    ageRestriction: null,
    doorTime: null,
    reentryPolicy: null,
    bagPolicy: null,
    prohibitedItems: null,
    dressCode: null,
    primarySource: 'TICKETMASTER',
    confidence: 'TRUSTED_SOURCE',
    fieldProvenance: { title: 'TICKETMASTER' },
    minPriceCents: null,
    artistCount: 0,
    createdAt: new Date('2026-09-01T00:00:00Z'),
    updatedAt: new Date('2026-09-01T00:00:00Z'),
    ...overrides,
  };
}

interface World {
  keep?: Record<string, unknown> | null;
  merged?: Record<string, unknown> | null;
  keptArtists?: Array<{ artistId: string; sortOrder: number }>;
  mergedArtists?: string[];
  mergedGenres?: string[];
  mergedStates?: Array<{ userId: string; state: string; createdAt: Date }>;
  // What each report UPDATE ... RETURNING hands back.
  answered?: ReportRow[]; // step 1
  consolidated?: ReportRow[]; // step 2
  moved?: string[]; // step 4 (ids)
}

interface ReportRow {
  id: string;
  eventId: string;
  reason: string;
}

function world(w: World): OpResolver {
  return (op) => {
    if (op.root === 'update' && tableOf(op) === eventReports) {
      const step = ops
        .filter((o) => o.root === 'update' && tableOf(o) === eventReports)
        .indexOf(op);
      if (step === 0) return w.answered ?? [];
      if (step === 1) return w.consolidated ?? [];
      if (step === 3) return (w.moved ?? []).map((id) => ({ id }));
      return [];
    }
    if (op.root !== 'select') return undefined;
    const table = tableOf(op);
    const keys = selectedKeys(op);

    if (table === events) {
      if (keys.includes('event')) {
        const detail = w.keep === undefined ? eventRow(KEEP) : w.keep;
        return detail
          ? [
              {
                event: detail,
                venueId: null,
                venueName: null,
                venueSlug: null,
                venueCity: null,
                venueState: null,
              },
            ]
          : [];
      }
      const params = whereOf(op, dialect).params;
      if (params.includes(KEEP))
        return w.keep === undefined ? [eventRow(KEEP)] : w.keep ? [w.keep] : [];
      if (params.includes(MERGE))
        return w.merged === undefined ? [eventRow(MERGE)] : w.merged ? [w.merged] : [];
      return [];
    }
    if (table === eventArtists) {
      if (keys.includes('eventId')) return [];
      if (keys.includes('sortOrder')) return w.keptArtists ?? [];
      return (w.mergedArtists ?? []).map((artistId) => ({ artistId }));
    }
    if (table === eventGenres) {
      return keys.includes('genreId') ? (w.mergedGenres ?? []).map((genreId) => ({ genreId })) : [];
    }
    if (table === userEventStates) return w.mergedStates ?? [];
    return undefined;
  };
}

let ops: RecordedOp[] = [];

function useWorld(w: World): void {
  ops = installFakeDb(db as never, [], world(w)).ops;
}

function writes(root: 'insert' | 'update' | 'delete', table: unknown): RecordedOp[] {
  return ops.filter((op) => op.root === root && op.steps[0]?.args[0] === table);
}

function setOf(op: RecordedOp | undefined): Record<string, unknown> {
  return stepArg(op!, 'set') as Record<string, unknown>;
}

function valuesOf(op: RecordedOp | undefined): unknown {
  return stepArg(op!, 'values');
}

function keepUpdate(): RecordedOp {
  return writes('update', events)[0]!;
}

describe('mergeEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(acquireDedupLock).mockReset();
  });

  it('serializes on the dedup lock so it cannot interleave with ingestion', async () => {
    useWorld({});

    await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

    expect(acquireDedupLock).toHaveBeenCalledOnce();
  });

  it('404s when either event is missing, changing nothing', async () => {
    useWorld({ keep: null });
    await expect(mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE })).rejects.toThrow(
      'Event to keep was not found',
    );

    useWorld({ merged: null });
    await expect(
      mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(writes('delete', events)).toHaveLength(0);
    expect(writes('update', eventSources)).toHaveLength(0);
  });

  it('redirects every row that belonged to the merged event onto the kept event', async () => {
    useWorld({});

    await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

    const redirected: Array<[unknown, string]> = [
      [eventSources, 'eventId'],
      [eventExternalIds, 'eventId'],
      [ticketLinks, 'eventId'],
      [eventMatchCandidates, 'candidateEventId'],
      [incomingEvents, 'matchedEventId'],
      [communitySubmissions, 'mergedEventId'],
    ];
    for (const [table, column] of redirected) {
      const [op] = writes('update', table);
      expect(setOf(op), column).toEqual({ [column]: KEEP });
      expect(whereOf(op, dialect).params, column).toEqual([MERGE]);
    }
  });

  it('moves the two non-cascading references before deleting the merged event', async () => {
    useWorld({});

    await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

    const indexOf = (root: string, table: unknown) =>
      ops.findIndex((op) => op.root === root && op.steps[0]?.args[0] === table);
    const deleteIndex = indexOf('delete', events);
    expect(deleteIndex).toBeGreaterThan(-1);
    expect(indexOf('update', incomingEvents)).toBeLessThan(deleteIndex);
    expect(indexOf('update', communitySubmissions)).toBeLessThan(deleteIndex);
    expect(indexOf('update', eventSources)).toBeLessThan(deleteIndex);
    expect(indexOf('update', ticketLinks)).toBeLessThan(deleteIndex);
    expect(whereOf(ops[deleteIndex], dialect).params).toEqual([MERGE]);
  });

  it("unions artists, appending the merged event's new ones after the kept lineup, never as headliner", async () => {
    useWorld({
      keptArtists: [
        { artistId: A1, sortOrder: 0 },
        { artistId: A2, sortOrder: 4 },
      ],
      mergedArtists: [A2, A3],
    });

    await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

    expect(valuesOf(writes('insert', eventArtists)[0])).toEqual([
      { eventId: KEEP, artistId: A3, isHeadliner: false, sortOrder: 5 },
    ]);
    expect(setOf(keepUpdate()).artistCount).toBe(3);
  });

  it('adds nothing when the merged event has no artists the kept one lacks', async () => {
    useWorld({ keptArtists: [{ artistId: A1, sortOrder: 0 }], mergedArtists: [A1] });

    await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

    expect(writes('insert', eventArtists)).toHaveLength(0);
    expect(setOf(keepUpdate()).artistCount).toBe(1);
  });

  it('unions genres and copies saved states, both ignoring rows that already exist', async () => {
    const createdAt = new Date('2026-09-05T00:00:00Z');
    useWorld({ mergedGenres: [G1], mergedStates: [{ userId: 'u1', state: 'GOING', createdAt }] });

    await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

    const [genreInsert] = writes('insert', eventGenres);
    expect(valuesOf(genreInsert)).toEqual([{ eventId: KEEP, genreId: G1 }]);
    expect(genreInsert?.steps.some((s) => s.name === 'onConflictDoNothing')).toBe(true);

    const [stateInsert] = writes('insert', userEventStates);
    expect(valuesOf(stateInsert)).toEqual([
      { userId: 'u1', state: 'GOING', createdAt, eventId: KEEP },
    ]);
    expect(stateInsert?.steps.some((s) => s.name === 'onConflictDoNothing')).toBe(true);
  });

  it('skips the genre and state inserts when there is nothing to copy', async () => {
    useWorld({});

    await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

    expect(writes('insert', eventGenres)).toHaveLength(0);
    expect(writes('insert', userEventStates)).toHaveLength(0);
  });

  it('keeps every field of the kept event by default, but recomputes the minimum price from the moved ticket links', async () => {
    useWorld({});

    await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

    const set = setOf(keepUpdate());
    expect(set).not.toHaveProperty('title');
    expect(set).not.toHaveProperty('description');
    expect(set.fieldProvenance).toEqual({ title: 'TICKETMASTER' });
    expect(set.lastVerifiedAt).toBeInstanceOf(Date);
    const { sql } = dialect.sqlToQuery(set.minPriceCents as never);
    expect(sql).toContain('select min("ticket_links"."price_min_cents") from "ticket_links"');
  });

  it('takes a field from the merged event when the admin chose "merge", and stamps it ADMIN', async () => {
    useWorld({});

    await mergeEvents(ADMIN, {
      keepEventId: KEEP,
      mergeEventId: MERGE,
      fieldOverrides: { description: 'merge', title: 'keep', dressCode: 'keep' },
    });

    const set = setOf(keepUpdate());
    expect(set.description).toBe('Bass all night.');
    expect(set).not.toHaveProperty('title');
    expect(set.fieldProvenance).toEqual({ title: 'TICKETMASTER', description: 'ADMIN' });
  });

  it('does not stamp provenance for fields the merge rules never weigh', async () => {
    useWorld({ merged: eventRow(MERGE, { ageRestriction: '21+' }) });

    await mergeEvents(ADMIN, {
      keepEventId: KEEP,
      mergeEventId: MERGE,
      fieldOverrides: { ageRestriction: 'merge' },
    });

    const set = setOf(keepUpdate());
    expect(set.ageRestriction).toBe('21+');
    expect(set.fieldProvenance).toEqual({ title: 'TICKETMASTER' });
  });

  it('refuses a field choice that would leave the end at or before the start', async () => {
    useWorld({
      keep: eventRow(KEEP, { endsAt: new Date('2026-10-18T04:00:00Z') }),
      merged: eventRow(MERGE, { startsAt: new Date('2026-10-18T05:00:00Z') }),
    });

    await expect(
      mergeEvents(ADMIN, {
        keepEventId: KEEP,
        mergeEventId: MERGE,
        fieldOverrides: { startsAt: 'merge' },
      }),
    ).rejects.toBeInstanceOf(ValidationError);
    expect(writes('delete', events)).toHaveLength(0);
  });

  it('records the merge in the audit log, including which fields came from the merged event', async () => {
    useWorld({});

    await mergeEvents(ADMIN, {
      keepEventId: KEEP,
      mergeEventId: MERGE,
      fieldOverrides: { description: 'merge' },
    });

    expect(valuesOf(writes('insert', adminAuditLog)[0])).toMatchObject({
      adminId: ADMIN,
      action: 'merge_events',
      targetType: 'event',
      targetId: KEEP,
      details: {
        mergedEventId: MERGE,
        mergedTitle: 'KNOCK2 -- NYC',
        mergedSlug: 'knock2-nyc',
        fieldsTakenFromMerged: ['description'],
      },
    });
  });

  it("returns the kept event's detail after the merge", async () => {
    useWorld({});

    const result = await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

    expect(result.id).toBe(KEEP);
    expect(result.title).toBe('Knock2 at Brooklyn Mirage');
  });

  describe('lock order', () => {
    it('takes the dedup lock before any statement, then locks the merged event FOR UPDATE, then the kept event FOR NO KEY UPDATE', async () => {
      useWorld({});
      let statementsBeforeLock = -1;
      vi.mocked(acquireDedupLock).mockImplementation(async () => {
        statementsBeforeLock = ops.length;
      });

      await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

      expect(statementsBeforeLock).toBe(0);
      const [first, second] = ops;
      expect(whereOf(first, dialect).params).toEqual([MERGE]);
      expect(first?.steps.find((s) => s.name === 'for')?.args).toEqual(['update']);
      expect(whereOf(second, dialect).params).toEqual([KEEP]);
      expect(second?.steps.find((s) => s.name === 'for')?.args).toEqual(['no key update']);
    });

    it('never names a unique-key column when it writes the kept event, which is why NO KEY UPDATE is enough', async () => {
      useWorld({});

      // Every field an admin can pull over, all at once.
      await mergeEvents(ADMIN, {
        keepEventId: KEEP,
        mergeEventId: MERGE,
        fieldOverrides: Object.fromEntries(MERGEABLE_EVENT_FIELDS.map((f) => [f, 'merge'])),
      });

      const set = setOf(keepUpdate());
      for (const field of MERGEABLE_EVENT_FIELDS) expect(set, field).toHaveProperty(field);
      // Unique or primary-key columns of events, found from the schema rather than a hand-kept list.
      const uniqueKeys = Object.entries(events)
        .filter(([, col]) => {
          const c = col as Partial<PgColumn>;
          return c.isUnique === true || c.primary === true;
        })
        .map(([key]) => key);
      expect(uniqueKeys).toContain('slug');
      for (const key of uniqueKeys) expect(set, key).not.toHaveProperty(key);
      // And nothing outside the mergeable fields plus the merge's own bookkeeping.
      const allowed = new Set<string>([
        ...MERGEABLE_EVENT_FIELDS,
        'fieldProvenance',
        'artistCount',
        'minPriceCents',
        'lastVerifiedAt',
        'updatedAt',
      ]);
      expect(Object.keys(set).filter((key) => !allowed.has(key))).toEqual([]);
    });

    it('404s on a missing merged event before it ever reads the kept one', async () => {
      useWorld({ merged: null });

      await expect(mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE })).rejects.toThrow(
        'Event to merge was not found',
      );
      expect(ops.filter((op) => op.root === 'select')).toHaveLength(1);
    });
  });

  describe('listing reports', () => {
    const reportUpdates = () => writes('update', eventReports);
    const opIndex = (op: RecordedOp | undefined) => ops.indexOf(op!);

    it('runs steps 1-5 as five report updates in order, all before the merged event is deleted', async () => {
      useWorld({});

      await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

      const updates = reportUpdates();
      expect(updates).toHaveLength(5);
      const deleteIndex = opIndex(writes('delete', events)[0]);
      for (const update of updates) expect(opIndex(update)).toBeLessThan(deleteIndex);
      const indexes = updates.map(opIndex);
      expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    });

    it('step 1 resolves as EVENT_MERGED by the admin: only OPEN reports, only DUPLICATE ones that name the kept event or none', async () => {
      useWorld({});

      await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

      const [step1] = reportUpdates();
      const set = setOf(step1);
      expect(set).toMatchObject({
        status: 'RESOLVED',
        resolution: 'EVENT_MERGED',
        reviewedBy: ADMIN,
      });
      expect(set.reviewedAt).toBeInstanceOf(Date);
      expect(set).not.toHaveProperty('resolutionNote');

      // OPEN; (on merged, DUPLICATE, duplicate_of null or kept) or (on kept, duplicate_of merged).
      // The "kept or none" predicate is what lets a DUPLICATE report naming a third event fall through
      // to step 4, which moves it and leaves it OPEN.
      const where = whereOf(step1, dialect);
      expect(where.params).toEqual(['OPEN', MERGE, 'DUPLICATE', KEEP, KEEP, MERGE]);
      expect(where.sql).toContain('is null');
    });

    it('step 2 consolidates a reporter who has an OPEN report on each event, with the note', async () => {
      useWorld({});

      await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

      const step2 = reportUpdates()[1];
      expect(setOf(step2)).toMatchObject({
        status: 'RESOLVED',
        resolution: 'EVENT_MERGED',
        reviewedBy: ADMIN,
        resolutionNote: 'Consolidated after event merge',
      });
      const where = whereOf(step2, dialect);
      expect(where.params).toEqual(['OPEN', MERGE, KEEP]);
      expect(where.sql).toContain('in (select r.reporter_id');
      expect(where.sql).toContain("r.status = 'OPEN'");
    });

    it('step 3 clears the pairs that would self-reference, before the repoints, whatever their status', async () => {
      useWorld({});

      await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

      const [, , step3, step4, step5] = reportUpdates();
      expect(setOf(step3)).toEqual({ duplicateOfEventId: null });
      const where = whereOf(step3, dialect);
      expect(where.params).toEqual([MERGE, KEEP, KEEP, MERGE]);
      expect(where.sql).not.toContain('"status"');
      expect(opIndex(step3)).toBeLessThan(opIndex(step4));
      expect(opIndex(step3)).toBeLessThan(opIndex(step5));
    });

    it('step 4 moves every report of the merged event, any status; step 5 repoints the duplicate pointers', async () => {
      useWorld({});

      await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

      const [, , , step4, step5] = reportUpdates();
      expect(setOf(step4)).toEqual({ eventId: KEEP });
      const where4 = whereOf(step4, dialect);
      expect(where4.params).toEqual([MERGE]);
      expect(where4.sql).not.toContain('"status"');
      expect(setOf(step5)).toEqual({ duplicateOfEventId: KEEP });
      expect(whereOf(step5, dialect).params).toEqual([MERGE]);
    });

    it('step 5 first locks the third-event reports that name the merged event, in id order', async () => {
      useWorld({});

      await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

      const step5 = reportUpdates()[4]!;
      const lock = ops.find(
        (op) =>
          op.root === 'select' &&
          tableOf(op) === eventReports &&
          op.steps.some((s) => s.name === 'for'),
      )!;
      expect(lock.steps.find((s) => s.name === 'for')?.args[0]).toBe('update');
      expect(whereOf(lock, dialect).params).toEqual([MERGE]);
      expect(whereOf(lock, dialect).sql).toContain('"duplicate_of_event_id"');
      const order = lock.steps.find((s) => s.name === 'orderBy')!.args;
      expect(order.map((o) => dialect.sqlToQuery(o as never).sql)).toEqual([
        '"event_reports"."id" asc',
      ]);
      expect(opIndex(lock)).toBeLessThan(opIndex(step5));
      expect(opIndex(lock)).toBeGreaterThan(opIndex(reportUpdates()[3]!));
    });

    it('writes one report_resolved audit row per auto-resolved report, answered and consolidated alike', async () => {
      useWorld({
        answered: [{ id: 'r1', eventId: MERGE, reason: 'DUPLICATE' }],
        consolidated: [{ id: 'r2', eventId: MERGE, reason: 'WRONG_DATE_TIME' }],
      });

      await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

      const batch = writes('insert', adminAuditLog).find((op) => Array.isArray(valuesOf(op)));
      expect(valuesOf(batch)).toEqual([
        {
          adminId: ADMIN,
          action: 'report_resolved',
          targetType: 'report',
          targetId: 'r1',
          details: {
            eventId: MERGE,
            reason: 'DUPLICATE',
            resolution: 'EVENT_MERGED',
            note: null,
            mergedEventId: MERGE,
            keptEventId: KEEP,
          },
        },
        {
          adminId: ADMIN,
          action: 'report_resolved',
          targetType: 'report',
          targetId: 'r2',
          details: {
            eventId: MERGE,
            reason: 'WRONG_DATE_TIME',
            resolution: 'EVENT_MERGED',
            note: 'Consolidated after event merge',
            mergedEventId: MERGE,
            keptEventId: KEEP,
          },
        },
      ]);
      expect(opIndex(batch)).toBeLessThan(opIndex(writes('delete', events)[0]));
    });

    it('writes no report audit statement when nothing was auto-resolved', async () => {
      useWorld({ moved: ['r9'] });

      await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

      const inserts = writes('insert', adminAuditLog);
      expect(inserts).toHaveLength(1);
      expect(valuesOf(inserts[0])).toMatchObject({ action: 'merge_events' });
    });

    it('records reportsMoved and reportsAutoResolved in the merge audit details', async () => {
      useWorld({
        answered: [{ id: 'r1', eventId: MERGE, reason: 'DUPLICATE' }],
        consolidated: [
          { id: 'r2', eventId: MERGE, reason: 'SPAM' },
          { id: 'r3', eventId: MERGE, reason: 'SCAM' },
        ],
        moved: ['r1', 'r2', 'r3', 'r4'],
      });

      await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

      const mergeAudit = writes('insert', adminAuditLog).find(
        (op) => (valuesOf(op) as { action?: string }).action === 'merge_events',
      );
      expect(valuesOf(mergeAudit)).toMatchObject({
        details: { reportsMoved: 4, reportsAutoResolved: 3 },
      });
    });

    it('reports zero counts for an event nobody reported', async () => {
      useWorld({});

      await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE });

      expect(valuesOf(writes('insert', adminAuditLog)[0])).toMatchObject({
        details: { reportsMoved: 0, reportsAutoResolved: 0 },
      });
    });

    it('touches no report when either event is missing', async () => {
      useWorld({ keep: null });
      await expect(
        mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(reportUpdates()).toHaveLength(0);
    });
  });

  describe('write errors', () => {
    const wrap = (cause: object) =>
      new DrizzleQueryError('update', [], Object.assign(new Error('pg'), cause));

    function failReportMove(err: unknown): void {
      const base = world({});
      ops = installFakeDb(db as never, [], (op) => {
        const moving = op.steps.some(
          (s) => s.name === 'set' && 'eventId' in (s.args[0] as Record<string, unknown>),
        );
        if (op.root === 'update' && tableOf(op) === eventReports && moving) throw err;
        return base(op);
      }).ops;
    }

    it('maps a one-open-report collision on the repoint to a retryable 409', async () => {
      failReportMove(wrap({ code: '23505', constraint: 'uq_event_reports_open_per_reporter' }));

      await expect(
        mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE }),
      ).rejects.toBeInstanceOf(ConflictError);
    });

    it('maps a deadlock victim (40P01) to a retryable 409', async () => {
      failReportMove(wrap({ code: '40P01' }));

      const err = await mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE }).catch(
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as Error).message).toContain('retry');
    });

    it('does not remap a unique violation on another constraint', async () => {
      const original = wrap({ code: '23505', constraint: 'event_sources_pkey' });
      failReportMove(original);

      await expect(mergeEvents(ADMIN, { keepEventId: KEEP, mergeEventId: MERGE })).rejects.toBe(
        original,
      );
    });
  });
});
