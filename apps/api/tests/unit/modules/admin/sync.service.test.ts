import { DrizzleQueryError } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/db/client', () => ({ db: { select: vi.fn(), insert: vi.fn() } }));
vi.mock('../../../../src/integrations/ticketmaster', () => ({ fetchAllEvents: vi.fn() }));
vi.mock('../../../../src/dedup/processor', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/dedup/processor')>()),
  drainPending: vi.fn(),
}));

import { db } from '../../../../src/db/client';
import { syncStatus } from '../../../../src/db/schema/admin';
import { incomingEvents } from '../../../../src/db/schema/event-sources';
import { fetchAllEvents } from '../../../../src/integrations/ticketmaster';
import {
  DedupDrainStoppedError,
  drainPending,
  type DrainTally,
} from '../../../../src/dedup/processor';
import { MAX_JSON_DEPTH } from '../../../../src/integrations/sanitize';
import { logger } from '../../../../src/utils/logger';
import {
  TM_TARGET_STATES,
  getSyncStatus,
  syncTicketmaster,
} from '../../../../src/modules/admin/sync.service';
import { fakeChain, insertsInto, stepArg } from '../../../helpers/fake-db';
import type { RecordedOp } from '../../../helpers/fake-db';

/** Scripts the drain: it adds `counts` to the tally it is handed, the way the real one does as it goes. */
function drains(
  counts: Partial<Omit<DrainTally, 'deferredByCode'>> & { codes?: Record<string, number> } = {},
): void {
  vi.mocked(drainPending).mockImplementation(async (_batchSize, tally) => {
    const t = tally!;
    t.processed += counts.processed ?? 0;
    t.failed += counts.failed ?? 0;
    t.skipped += counts.skipped ?? 0;
    t.deferred += counts.deferred ?? 0;
    t.retries += counts.retries ?? 0;
    for (const [code, n] of Object.entries(counts.codes ?? {})) t.deferredByCode.set(code, n);
    return t;
  });
}

/** Next queued result, or [] when the queue is empty. A queued Error is thrown when the chain is awaited. */
function nextResult(queue: unknown[]): unknown {
  if (queue.length === 0) return [];
  const value = queue.shift();
  if (value instanceof Error) throw value;
  return value;
}

/** Non-transactional analog of tests/helpers/fake-db.ts's createFakeTx, for code that calls
 * db.select()/db.insert() directly rather than inside a db.transaction() callback. */
function queueDb(selectResults: unknown[] = [], insertResults: unknown[] = []): RecordedOp[] {
  const ops: RecordedOp[] = [];
  const selectQueue = [...selectResults];
  const insertQueue = [...insertResults];

  vi.mocked(db.select).mockImplementation((...args: unknown[]) => {
    const op: RecordedOp = { root: 'select', steps: [{ name: 'select', args }] };
    ops.push(op);
    return fakeChain(() => nextResult(selectQueue), op.steps) as never;
  });
  vi.mocked(db.insert).mockImplementation((...args: unknown[]) => {
    const op: RecordedOp = { root: 'insert', steps: [{ name: 'insert', args }] };
    ops.push(op);
    return fakeChain(() => nextResult(insertQueue), op.steps) as never;
  });
  return ops;
}

function rawEvent(id: string) {
  return { id, name: `Event ${id}`, dates: { start: { dateTime: '2024-10-01T00:00:00Z' } } };
}

/** A driver error the way drizzle surfaces it: params embedded in the message, code on .cause. */
function drizzleError(code: string | undefined, marker = 'MARKER-PAYLOAD'): DrizzleQueryError {
  const cause = Object.assign(new Error('driver failure'), code === undefined ? {} : { code });
  return new DrizzleQueryError('insert into "incoming_events" values ($1)', [marker], cause);
}

function nested(depth: number): unknown {
  let value: unknown = 'leaf';
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

/** Fetch returns `events` for the first state only. */
function fetchOnlyFirstState(events: unknown[]): void {
  vi.mocked(fetchAllEvents).mockImplementation(async ({ stateCode }) =>
    stateCode === TM_TARGET_STATES[0] ? (events as never) : [],
  );
}

function statusValues(ops: RecordedOp[]): Array<Record<string, unknown>> {
  return insertsInto(ops, syncStatus).map((op) => stepArg(op, 'values') as Record<string, unknown>);
}

describe('syncTicketmaster', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('stages events, drains the dedup pipeline, and records success', async () => {
    vi.mocked(fetchAllEvents).mockImplementation(async ({ stateCode }) =>
      stateCode === TM_TARGET_STATES[0] ? [rawEvent('tm-1'), rawEvent('tm-2')] : [],
    );
    const ops = queueDb([[], []]);
    drains({ processed: 2 });

    const result = await syncTicketmaster();

    expect(result).toEqual({
      eventsStaged: 2,
      eventsProcessed: 2,
      eventsFailed: 0,
      eventsSkipped: 0,
      eventsDeferred: 0,
      eventsRejected: 0,
      eventsSanitized: 0,
    });
    expect(fetchAllEvents).toHaveBeenCalledTimes(TM_TARGET_STATES.length);

    const staged = insertsInto(ops, incomingEvents);
    expect(staged).toHaveLength(2);
    expect(stepArg(staged[0]!, 'values')).toMatchObject({
      sourceType: 'TICKETMASTER',
      externalId: 'tm-1',
      status: 'PENDING',
    });

    const statusUpsert = insertsInto(ops, syncStatus);
    expect(statusUpsert).toHaveLength(1);
    expect(stepArg(statusUpsert[0]!, 'values')).toMatchObject({
      sourceType: 'TICKETMASTER',
      eventsSynced: 2,
      lastError: null,
    });
  });

  it('skips staging when a PENDING row already exists for the same external ID', async () => {
    vi.mocked(fetchAllEvents).mockImplementation(async ({ stateCode }) =>
      stateCode === TM_TARGET_STATES[0] ? [rawEvent('tm-dup')] : [],
    );
    const ops = queueDb([[{ id: 'existing-pending' }]]);
    drains();

    const result = await syncTicketmaster();

    expect(result).toEqual({
      eventsStaged: 0,
      eventsProcessed: 0,
      eventsFailed: 0,
      eventsSkipped: 1,
      eventsDeferred: 0,
      eventsRejected: 0,
      eventsSanitized: 0,
    });
    expect(insertsInto(ops, incomingEvents)).toHaveLength(0);
  });

  it('handles an empty result set across every state', async () => {
    vi.mocked(fetchAllEvents).mockResolvedValue([]);
    const ops = queueDb([]);
    drains();

    const result = await syncTicketmaster();

    expect(result).toEqual({
      eventsStaged: 0,
      eventsProcessed: 0,
      eventsFailed: 0,
      eventsSkipped: 0,
      eventsDeferred: 0,
      eventsRejected: 0,
      eventsSanitized: 0,
    });
    expect(insertsInto(ops, incomingEvents)).toHaveLength(0);
    const statusUpsert = insertsInto(ops, syncStatus);
    expect(stepArg(statusUpsert[0]!, 'values')).toMatchObject({ eventsSynced: 0 });
  });

  it('records the failure in sync_status and re-throws, keeping any events staged before the failure', async () => {
    vi.mocked(fetchAllEvents).mockImplementation(async ({ stateCode }) => {
      if (stateCode === TM_TARGET_STATES[0]) return [rawEvent('tm-1')];
      if (stateCode === TM_TARGET_STATES[1])
        throw new Error('Ticketmaster API error: 500 on events.json');
      return [];
    });
    const ops = queueDb([[]]);

    await expect(syncTicketmaster()).rejects.toThrow('Ticketmaster API error: 500');

    expect(insertsInto(ops, incomingEvents)).toHaveLength(1);
    const statusUpsert = insertsInto(ops, syncStatus);
    expect(statusUpsert).toHaveLength(1);
    expect(stepArg(statusUpsert[0]!, 'values')).toMatchObject({
      sourceType: 'TICKETMASTER',
      lastError: 'Ticketmaster API error: 500 on events.json',
    });
    expect(drainPending).not.toHaveBeenCalled();
  });

  describe('poison records', () => {
    function drainOnce(): void {
      drains();
    }

    // S1
    it('skips a record the database rejects as bad data and keeps going', async () => {
      fetchOnlyFirstState([rawEvent('bad'), rawEvent('good')]);
      const ops = queueDb([], [drizzleError('22P05')]);
      drainOnce();

      const result = await syncTicketmaster();

      expect(result).toMatchObject({ eventsStaged: 1, eventsRejected: 1, eventsSkipped: 0 });
      expect(insertsInto(ops, incomingEvents)).toHaveLength(2);
      expect(drainPending).toHaveBeenCalled();
      const [success] = statusValues(ops);
      expect(success).toMatchObject({ eventsSynced: 1 });
      expect(success!.lastSuccessAt).toBeInstanceOf(Date);
    });

    // S2
    it('rejects a record nested past MAX_JSON_DEPTH as too-deep and continues', async () => {
      fetchOnlyFirstState([{ id: 'deep', x: nested(MAX_JSON_DEPTH + 5) }, rawEvent('good')]);
      const ops = queueDb();
      drainOnce();
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

      const result = await syncTicketmaster();

      expect(result).toMatchObject({ eventsStaged: 1, eventsRejected: 1 });
      expect(insertsInto(ops, incomingEvents)).toHaveLength(1);
      expect(warn.mock.calls[0]![0]).toMatchObject({ reason: 'too-deep', externalId: 'deep' });
    });

    // S3
    it('aborts on a connection error: no further records, no drain, payload-free last_error', async () => {
      fetchOnlyFirstState([rawEvent('a'), rawEvent('b'), rawEvent('c')]);
      const ops = queueDb([], [[], drizzleError('ECONNREFUSED')]);

      await expect(syncTicketmaster()).rejects.toBeInstanceOf(DrizzleQueryError);

      expect(insertsInto(ops, incomingEvents)).toHaveLength(2);
      expect(drainPending).not.toHaveBeenCalled();
      const [failure] = statusValues(ops);
      expect(failure!.lastError).toBe('Database error (ECONNREFUSED) during Ticketmaster sync');
      expect(failure!.lastSuccessAt).toBeUndefined();
    });

    // S4
    it('fails the run when every fetched record is rejected', async () => {
      fetchOnlyFirstState([rawEvent('a'), rawEvent('b')]);
      const ops = queueDb([], [drizzleError('22P02'), drizzleError('22P02')]);

      await expect(syncTicketmaster()).rejects.toThrow(
        'All 2 Ticketmaster records were rejected at staging',
      );

      expect(drainPending).not.toHaveBeenCalled();
      const rows = statusValues(ops);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        lastError: 'All 2 Ticketmaster records were rejected at staging (22P02: 2)',
      });
      expect(rows[0]!.lastSuccessAt).toBeUndefined();
      expect(rows[0]!.lastFailureAt).toBeInstanceOf(Date);
    });

    // S5
    it('never puts a database error message, with its bound params, in last_error', async () => {
      fetchOnlyFirstState([rawEvent('a')]);
      const ops = queueDb([], [drizzleError('57014', 'MARKER-PAYLOAD')]);

      await expect(syncTicketmaster()).rejects.toBeInstanceOf(DrizzleQueryError);

      const lastError = statusValues(ops)[0]!.lastError as string;
      expect(lastError).toContain('57014');
      expect(lastError).not.toContain('MARKER-PAYLOAD');
      expect(lastError).not.toContain('params:');
    });

    it('falls back to a code-less message when the driver error has no code', async () => {
      fetchOnlyFirstState([rawEvent('a')]);
      const ops = queueDb([], [drizzleError(undefined)]);

      await expect(syncTicketmaster()).rejects.toBeInstanceOf(DrizzleQueryError);

      expect(statusValues(ops)[0]!.lastError).toBe('Database error during Ticketmaster sync');
    });

    // S6
    it('rejects array elements that are not objects without touching the database', async () => {
      fetchOnlyFirstState([null, 'x', [1], rawEvent('good')]);
      const ops = queueDb();
      drainOnce();

      const result = await syncTicketmaster();

      expect(result).toMatchObject({ eventsRejected: 3, eventsStaged: 1 });
      expect(insertsInto(ops, incomingEvents)).toHaveLength(1);
    });

    // S7
    it('stages the sanitized record and counts it', async () => {
      fetchOnlyFirstState([
        { id: 'tm-\u0000x', name: 'a\u0000b\uD800', nested: { 'k\u0000': ['v\uDC00'] } },
        rawEvent('clean'),
      ]);
      const ops = queueDb();
      drainOnce();

      const result = await syncTicketmaster();

      expect(result).toMatchObject({ eventsStaged: 2, eventsSanitized: 1 });
      const [first] = insertsInto(ops, incomingEvents);
      expect(stepArg(first!, 'values')).toMatchObject({
        externalId: 'tm-x',
        rawData: { id: 'tm-x', name: 'ab\uFFFD', nested: { k: ['v\uFFFD'] } },
      });
    });

    it('does not count a sanitized record that was skipped as already pending', async () => {
      fetchOnlyFirstState([{ id: 'tm-1', name: 'a\u0000b' }]);
      queueDb([[{ id: 'existing' }]]);
      drainOnce();

      const result = await syncTicketmaster();

      expect(result).toMatchObject({ eventsSkipped: 1, eventsSanitized: 0, eventsStaged: 0 });
    });

    // S8
    it('rethrows the original error when recording the failure fails too', async () => {
      vi.mocked(fetchAllEvents).mockRejectedValue(
        new Error('Ticketmaster API error: 500 on events.json'),
      );
      queueDb([], [new Error('db is down')]);
      const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

      await expect(syncTicketmaster()).rejects.toThrow('Ticketmaster API error: 500');
      expect(error).toHaveBeenCalledTimes(2);
    });

    // S9
    it('logs at most 20 rejections per run, with no error object, and totals in the summary', async () => {
      const bad = Array.from({ length: 25 }, (_, i) => rawEvent(`bad-${i}`));
      bad[0] = rawEvent(`long-${'x'.repeat(300)}`);
      fetchOnlyFirstState([...bad, rawEvent('good')]);
      queueDb(
        [],
        bad.map(() => drizzleError('22P02')),
      );
      drainOnce();
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);

      await syncTicketmaster();

      expect(warn).toHaveBeenCalledTimes(20);
      for (const [fields] of warn.mock.calls) {
        expect(fields).not.toHaveProperty('err');
        expect(fields).toMatchObject({ reason: '22P02' });
      }
      expect((warn.mock.calls[0]![0] as { externalId: string }).externalId).toHaveLength(100);
      expect(info.mock.calls[0]![0]).toMatchObject({
        eventsRejected: 25,
        rejectedByReason: { '22P02': 25 },
      });
    });

    it('counts the warning cap per run, not per process', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      for (let run = 0; run < 2; run++) {
        const bad = Array.from({ length: 21 }, (_, i) => rawEvent(`bad-${i}`));
        fetchOnlyFirstState([...bad, rawEvent('good')]);
        queueDb(
          [],
          bad.map(() => drizzleError('22P02')),
        );
        drainOnce();
        await syncTicketmaster();
      }
      expect(warn).toHaveBeenCalledTimes(40);
    });

    // S10
    it('still drains when every fetched record is skipped or rejected but some were already pending', async () => {
      fetchOnlyFirstState([rawEvent('p1'), rawEvent('p2'), rawEvent('bad')]);
      const ops = queueDb([[{ id: 'x' }], [{ id: 'y' }], []], [drizzleError('22P05')]);
      drainOnce();

      const result = await syncTicketmaster();

      expect(result).toMatchObject({ eventsSkipped: 2, eventsRejected: 1, eventsStaged: 0 });
      expect(drainPending).toHaveBeenCalled();
      expect(statusValues(ops)[0]!.lastSuccessAt).toBeInstanceOf(Date);
    });

    it('records a payload-free note in last_error when a run succeeds with rejections', async () => {
      fetchOnlyFirstState([rawEvent('a'), rawEvent('bad'), rawEvent('c')]);
      const ops = queueDb([], [[], drizzleError('22P02', 'MARKER-PAYLOAD')]);
      drainOnce();

      await syncTicketmaster();

      const [success] = statusValues(ops);
      expect(success).toMatchObject({
        eventsSynced: 2,
        lastError: 'Succeeded; 1 of 3 records rejected at staging (22P02: 1)',
      });
      expect(success!.lastSuccessAt).toBeInstanceOf(Date);
      const set = stepArg(insertsInto(ops, syncStatus)[0]!, 'onConflictDoUpdate') as {
        set: Record<string, unknown>;
      };
      expect(set.set.lastError).toBe('Succeeded; 1 of 3 records rejected at staging (22P02: 1)');
    });

    it('adds a payload-free deferral note to last_error when the drain deferred rows', async () => {
      fetchOnlyFirstState([rawEvent('a')]);
      const ops = queueDb([[]]);
      drains({ processed: 1, deferred: 3, retries: 4, codes: { '57014': 2, '55P03': 1 } });
      const info = vi.spyOn(logger, 'info').mockImplementation(() => undefined);

      const result = await syncTicketmaster();

      expect(result).toMatchObject({ eventsProcessed: 1, eventsDeferred: 3 });
      const [success] = statusValues(ops);
      expect(success!.lastError).toBe(
        'Succeeded; 3 records deferred in the drain (57014: 2, 55P03: 1)',
      );
      expect(success!.lastSuccessAt).toBeInstanceOf(Date);
      expect(info.mock.calls[0]![0]).toMatchObject({
        eventsDeferred: 3,
        dedupRetries: 4,
        deferredByCode: { '57014': 2, '55P03': 1 },
      });
    });

    it('combines the deferral note with the rejection note', async () => {
      fetchOnlyFirstState([rawEvent('a'), rawEvent('bad')]);
      const ops = queueDb([], [[], drizzleError('22P02')]);
      drains({ deferred: 2, codes: { pool_timeout: 2 } });

      await syncTicketmaster();

      expect(statusValues(ops)[0]!.lastError).toBe(
        'Succeeded; 1 of 2 records rejected at staging (22P02: 1); 2 records deferred in the drain (pool_timeout: 2)',
      );
    });

    it('leaves last_error null when nothing was rejected or deferred', async () => {
      fetchOnlyFirstState([rawEvent('a')]);
      const ops = queueDb([[]]);
      drains({ processed: 1 });

      await syncTicketmaster();

      expect(statusValues(ops)[0]!.lastError).toBeNull();
    });

    it('records the drain-stopped failure by SQLSTATE, with the counts so far in the log', async () => {
      fetchOnlyFirstState([rawEvent('a')]);
      const ops = queueDb([[]]);
      const cause = Object.assign(new Error('pg: row (MARKER-PAYLOAD) conflicts'), {
        code: '55P03',
      });
      vi.mocked(drainPending).mockImplementation(async (_size, tally) => {
        tally!.processed = 5;
        tally!.deferred = 3;
        tally!.retries = 4;
        tally!.deferredByCode.set('55P03', 3);
        throw new DedupDrainStoppedError(cause);
      });
      const error = vi.spyOn(logger, 'error').mockImplementation(() => undefined);

      await expect(syncTicketmaster()).rejects.toBeInstanceOf(DedupDrainStoppedError);

      expect(statusValues(ops)[0]!.lastError).toBe(
        'Database error (55P03) during Ticketmaster sync',
      );
      expect(error.mock.calls[0]![1]).toBe('Ticketmaster sync failed');
      expect(error.mock.calls[0]![0]).toMatchObject({
        eventsProcessed: 5,
        eventsDeferred: 3,
        dedupRetries: 4,
        deferredByCode: { '55P03': 3 },
      });
    });

    it.each([
      ['a bare pool timeout', () => new Error('timeout exceeded when trying to connect')],
      [
        'a wrapped pool timeout',
        () =>
          new DrizzleQueryError(
            'insert into "incoming_events" values ($1)',
            ['MARKER-PAYLOAD'],
            new Error('Connection terminated due to connection timeout'),
          ),
      ],
    ])('writes a payload-free pool-timeout message when staging hits %s', async (_name, make) => {
      fetchOnlyFirstState([rawEvent('a')]);
      const ops = queueDb([], [make()]);

      await expect(syncTicketmaster()).rejects.toThrow();

      expect(statusValues(ops)[0]!.lastError).toBe(
        'Database pool timeout during Ticketmaster sync',
      );
    });

    it('writes the pool-timeout message when the drain stops on one', async () => {
      fetchOnlyFirstState([rawEvent('a')]);
      const ops = queueDb([[]]);
      vi.mocked(drainPending).mockRejectedValue(
        new DedupDrainStoppedError(new Error('timeout exceeded when trying to connect')),
      );

      await expect(syncTicketmaster()).rejects.toBeInstanceOf(DedupDrainStoppedError);

      expect(statusValues(ops)[0]!.lastError).toBe(
        'Database pool timeout during Ticketmaster sync',
      );
    });

    it.each(['22001', '22021', '54000', '54001'])(
      'rejects the record on SQLSTATE %s',
      async (code) => {
        fetchOnlyFirstState([rawEvent('bad'), rawEvent('good')]);
        queueDb([], [drizzleError(code)]);
        drainOnce();

        await expect(syncTicketmaster()).resolves.toMatchObject({ eventsRejected: 1 });
      },
    );

    it.each(['23505', '42P01', '55P03', '57014', '08006', '53300', '40P01'])(
      'aborts the run on SQLSTATE %s',
      async (code) => {
        fetchOnlyFirstState([rawEvent('a'), rawEvent('b')]);
        queueDb([], [drizzleError(code)]);

        await expect(syncTicketmaster()).rejects.toBeInstanceOf(DrizzleQueryError);
        expect(drainPending).not.toHaveBeenCalled();
      },
    );

    it('aborts on a plain JS error', async () => {
      fetchOnlyFirstState([rawEvent('a'), rawEvent('b')]);
      queueDb([], [new TypeError('boom')]);

      await expect(syncTicketmaster()).rejects.toThrow('boom');
    });
  });
});

describe('getSyncStatus', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('returns whatever rows exist', async () => {
    vi.mocked(db.select).mockReturnValue(fakeChain([{ sourceType: 'TICKETMASTER' }]) as never);

    await expect(getSyncStatus()).resolves.toEqual([{ sourceType: 'TICKETMASTER' }]);
  });

  it('returns an empty array when nothing has ever synced', async () => {
    vi.mocked(db.select).mockReturnValue(fakeChain([]) as never);

    await expect(getSyncStatus()).resolves.toEqual([]);
  });
});
