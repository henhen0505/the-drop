import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../src/db/client', () => ({
  db: { transaction: vi.fn(), update: vi.fn(), select: vi.fn() },
}));
vi.mock('../../../src/dedup/lock', () => ({ acquireDedupLock: vi.fn() }));
vi.mock('../../../src/utils/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));
vi.mock('../../../src/dedup/candidate-finder', () => ({ findCandidates: vi.fn() }));
vi.mock('../../../src/dedup/merger', () => ({
  mergeIntoEvent: vi.fn(),
  createCanonicalEvent: vi.fn(),
}));
vi.mock('../../../src/dedup/venue-matcher', () => ({ resolveVenue: vi.fn() }));

import { db } from '../../../src/db/client';
import { eventMatchCandidates } from '../../../src/db/schema/dedup';
import { incomingEvents } from '../../../src/db/schema/event-sources';
import { findCandidates } from '../../../src/dedup/candidate-finder';
import { DEFAULT_DEDUP_SETTINGS } from '../../../src/dedup/config';
import { createCanonicalEvent, mergeIntoEvent } from '../../../src/dedup/merger';
import { acquireDedupLock } from '../../../src/dedup/lock';
import {
  DedupDrainStoppedError,
  drainPending,
  newDrainTally,
  processIncomingEvent,
  transientKind,
} from '../../../src/dedup/processor';
import { logger } from '../../../src/utils/logger';
import type { CandidateEvent, DedupSettings } from '../../../src/dedup/types';
import { resolveVenue } from '../../../src/dedup/venue-matcher';
import { createFakeTx, fakeChain, insertsInto, stepArg, updatesOf } from '../../helpers/fake-db';
import type { RecordedStep } from '../../helpers/fake-db';

const AUTO_ON: DedupSettings = { ...DEFAULT_DEDUP_SETTINGS, autoMergeEnabled: true };

const TM_RAW = {
  id: 'tm-1',
  name: 'Knock2 Live at Brooklyn Mirage',
  url: 'https://www.ticketmaster.com/event/1',
  dates: { start: { dateTime: '2024-10-17T02:00:00Z' } },
  _embedded: {
    venues: [
      {
        id: 'tm-venue',
        name: 'Brooklyn Mirage',
        city: { name: 'Brooklyn' },
        state: { stateCode: 'NY' },
      },
    ],
    attractions: [{ name: 'Knock2' }],
  },
};

function stagedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'inc-1',
    sourceType: 'TICKETMASTER',
    externalId: 'tm-1',
    rawData: TM_RAW,
    status: 'PENDING',
    ...overrides,
  };
}

function candidate(overrides: Partial<CandidateEvent> = {}): CandidateEvent {
  return {
    eventId: 'evt-9',
    title: 'Knock2 Live at Brooklyn Mirage',
    startsAt: new Date('2024-10-17T02:00:00Z'),
    venueId: 'v-1',
    venueName: 'Brooklyn Mirage',
    venueTicketmasterId: null,
    venueSeatgeekId: null,
    artistNames: ['Knock2'],
    sourceTypes: ['SEATGEEK'],
    ...overrides,
  };
}

// The first statement of every attempt is SET LOCAL lock_timeout, so the queue starts with its result.
function runInTransaction(results: unknown[]) {
  const fake = createFakeTx([[], ...results]);
  vi.mocked(db.transaction).mockImplementation(((cb: (tx: never) => Promise<unknown>) =>
    cb(fake.tx)) as never);
  return fake;
}

describe('processIncomingEvent', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(resolveVenue).mockResolvedValue('v-1');
    vi.mocked(findCandidates).mockResolvedValue([]);
    vi.mocked(createCanonicalEvent).mockResolvedValue('evt-new');
  });

  it('skips rows that are no longer PENDING', async () => {
    runInTransaction([[stagedRow({ status: 'PROCESSED' })]]);

    const result = await processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS);

    expect(result.status).toBe('SKIPPED');
    expect(mergeIntoEvent).not.toHaveBeenCalled();
    expect(createCanonicalEvent).not.toHaveBeenCalled();
  });

  it('takes the external-ID fast path: refreshes the known event and skips scoring', async () => {
    const { tx, ops } = runInTransaction([[stagedRow()], [{ eventId: 'evt-1' }]]);

    const result = await processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS);

    expect(result).toMatchObject({
      status: 'PROCESSED',
      decision: 'AUTO_MERGE',
      reason: 'EXTERNAL_ID_MATCH',
      matchedEventId: 'evt-1',
      score: null,
    });
    expect(findCandidates).not.toHaveBeenCalled();
    expect(vi.mocked(mergeIntoEvent).mock.calls[0]?.[0]).toBe(tx);
    expect(mergeIntoEvent).toHaveBeenCalledWith(
      expect.anything(),
      'evt-1',
      expect.objectContaining({ title: 'Knock2 Live at Brooklyn Mirage' }),
      { sourceType: 'TICKETMASTER', externalId: 'tm-1', rawData: TM_RAW },
      'v-1',
    );
    const [update] = updatesOf(ops, incomingEvents);
    expect(stepArg(update!, 'set')).toMatchObject({
      status: 'PROCESSED',
      matchedEventId: 'evt-1',
      // A note left by an earlier deferral must not survive a success.
      error: null,
    });
  });

  it('does not queue a second candidate for a listing that is already awaiting review', async () => {
    const { ops } = runInTransaction([[stagedRow()], [], [{ score: 0.8 }]]);

    const result = await processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS);

    expect(result).toMatchObject({
      status: 'PROCESSED',
      decision: 'REVIEW',
      reason: 'ALREADY_QUEUED',
      matchedEventId: null,
      score: 0.8,
    });
    expect(findCandidates).not.toHaveBeenCalled();
    expect(insertsInto(ops, eventMatchCandidates)).toHaveLength(0);
  });

  it('creates a new canonical event when there are no candidates', async () => {
    runInTransaction([[stagedRow()], []]);

    const result = await processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS);

    expect(result).toMatchObject({
      status: 'PROCESSED',
      decision: 'NO_MATCH',
      reason: 'NO_CANDIDATES',
      matchedEventId: 'evt-new',
    });
    expect(createCanonicalEvent).toHaveBeenCalledOnce();
  });

  it('in the default REVIEW_ONLY mode queues even a perfect match for admin review', async () => {
    vi.mocked(findCandidates).mockResolvedValue([candidate()]);
    const { ops } = runInTransaction([[stagedRow()], []]);

    const result = await processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS);

    expect(result).toMatchObject({
      decision: 'REVIEW',
      reason: 'REVIEW_ONLY_MODE',
      matchedEventId: null,
    });
    expect(result.score).toBeGreaterThan(0.9);
    expect(mergeIntoEvent).not.toHaveBeenCalled();
    expect(createCanonicalEvent).not.toHaveBeenCalled();

    const [queued] = insertsInto(ops, eventMatchCandidates);
    expect(stepArg(queued!, 'values')).toMatchObject({
      incomingEventId: 'inc-1',
      candidateEventId: 'evt-9',
      incomingTitle: 'Knock2 Live at Brooklyn Mirage',
      venueScore: 1,
      matchDetails: expect.objectContaining({
        reason: 'REVIEW_ONLY_MODE',
        incomingSource: 'TICKETMASTER',
      }),
    });
  });

  it('auto-merges a strong match once auto-merge is enabled', async () => {
    vi.mocked(findCandidates).mockResolvedValue([candidate()]);
    runInTransaction([[stagedRow()], []]);

    const result = await processIncomingEvent('inc-1', AUTO_ON);

    expect(result).toMatchObject({
      decision: 'AUTO_MERGE',
      reason: 'SCORE',
      matchedEventId: 'evt-9',
    });
    expect(mergeIntoEvent).toHaveBeenCalledWith(
      expect.anything(),
      'evt-9',
      expect.anything(),
      expect.objectContaining({ sourceType: 'TICKETMASTER' }),
      'v-1',
    );
  });

  it('routes an adjacent-night listing from the same provider to review even with auto-merge on', async () => {
    vi.mocked(findCandidates).mockResolvedValue([
      candidate({ startsAt: new Date('2024-10-18T02:00:00Z'), sourceTypes: ['TICKETMASTER'] }),
    ]);
    runInTransaction([[stagedRow()], []]);

    const result = await processIncomingEvent('inc-1', AUTO_ON);

    expect(result).toMatchObject({ decision: 'REVIEW', reason: 'ADJACENT_DATE_GUARD' });
    expect(mergeIntoEvent).not.toHaveBeenCalled();
  });

  it('creates a new event when the best candidate is below the review threshold', async () => {
    vi.mocked(findCandidates).mockResolvedValue([
      candidate({
        title: 'Tiesto',
        venueName: 'Echostage',
        startsAt: new Date('2024-10-17T05:00:00Z'),
        artistNames: ['Tiesto'],
      }),
    ]);
    runInTransaction([[stagedRow()], []]);

    const result = await processIncomingEvent('inc-1', AUTO_ON);

    expect(result).toMatchObject({ decision: 'NO_MATCH', reason: 'BELOW_REVIEW_THRESHOLD' });
    expect(createCanonicalEvent).toHaveBeenCalledOnce();
  });

  it('marks the staging row FAILED (after rollback) when the event is invalid', async () => {
    runInTransaction([[stagedRow({ rawData: {}, externalId: null })]]);
    const steps: RecordedStep[] = [];
    vi.mocked(db.update).mockReturnValue(fakeChain([], steps) as never);

    const result = await processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS);

    expect(result.status).toBe('FAILED');
    expect(result.error).toMatch(/Invalid incoming event: missing title/);
    expect(steps.find((s) => s.name === 'set')?.args[0]).toMatchObject({
      status: 'FAILED',
      error: expect.stringMatching(/missing title/),
    });
  });

  it('fails cleanly for a source type that has no extractor', async () => {
    runInTransaction([[stagedRow({ sourceType: 'SPOTIFY', externalId: null })]]);
    vi.mocked(db.update).mockReturnValue(fakeChain([]) as never);

    const result = await processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS);

    expect(result.status).toBe('FAILED');
    expect(result.error).toMatch(/No event extractor/);
  });

  it('still reports FAILED when recording the failure itself throws', async () => {
    runInTransaction([[stagedRow({ rawData: {}, externalId: null })]]);
    vi.mocked(db.update).mockImplementation(() => {
      throw new Error('db down');
    });

    const result = await processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS);

    expect(result.status).toBe('FAILED');
  });
});

const withCode = (code: string): Error =>
  Object.assign(new Error('pg: row (secret-value) conflicts'), { code });
const poolTimeout = () => new Error('timeout exceeded when trying to connect');

describe('transientKind', () => {
  it('sorts lock conflicts, timeouts and connection-class errors; everything else is permanent', () => {
    expect(transientKind(withCode('55P03'))).toEqual({ kind: 'contention', code: '55P03' });
    expect(transientKind(withCode('40P01'))).toEqual({ kind: 'contention', code: '40P01' });
    expect(transientKind(new DrizzleQueryError('q', [], withCode('55P03')))).toEqual({
      kind: 'contention',
      code: '55P03',
    });
    for (const code of ['57014', '57P01', '57P02', '57P03', '53300', '08000', '08006', '08P01']) {
      expect(transientKind(withCode(code))).toEqual({ kind: 'timeout', code });
    }
    expect(transientKind(poolTimeout())).toEqual({ kind: 'timeout', code: 'pool_timeout' });
    expect(
      transientKind(
        new DrizzleQueryError(
          'q',
          [],
          new Error('Connection terminated due to connection timeout'),
        ),
      ),
    ).toEqual({ kind: 'timeout', code: 'pool_timeout' });
    for (const code of ['23505', '22021', '42P01', '57P04', '53200']) {
      expect(transientKind(withCode(code))).toBeUndefined();
    }
    expect(transientKind(new Error('Invalid incoming event: missing title'))).toBeUndefined();
    expect(transientKind(new Error('Connection terminated unexpectedly'))).toBeUndefined();
  });
});

describe('processIncomingEvent: transient database errors', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.mocked(resolveVenue).mockResolvedValue('v-1');
    vi.mocked(findCandidates).mockResolvedValue([]);
    vi.mocked(createCanonicalEvent).mockResolvedValue('evt-new');
    vi.mocked(db.update).mockReturnValue(fakeChain([]) as never);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Makes db.transaction reject with each queued error in turn, then run the happy path. */
  function failThenRun(errors: unknown[]) {
    const queue = [...errors];
    let attempts = 0;
    vi.mocked(db.transaction).mockImplementation((async (cb: (tx: never) => Promise<unknown>) => {
      attempts++;
      const next = queue.shift();
      if (next !== undefined) throw next;
      return cb(createFakeTx([[], [stagedRow()], []]).tx);
    }) as never);
    return () => attempts;
  }

  /**
   * The real shape when the backend dies mid-transaction: the callback's statement fails with the
   * SQLSTATE, then drizzle's ROLLBACK fails on the dead client and its code-less error is what
   * db.transaction rejects with.
   */
  function dieInCallback(innerErr: unknown) {
    let attempts = 0;
    vi.mocked(db.transaction).mockImplementation((async (cb: (tx: never) => Promise<unknown>) => {
      attempts++;
      const dead = {
        execute: () => Promise.reject(innerErr),
      } as never;
      try {
        await cb(dead);
      } catch {
        throw new DrizzleQueryError(
          'rollback',
          [],
          new Error('Client has encountered a connection error and is not queryable'),
        );
      }
    }) as never);
    return () => attempts;
  }

  async function settle<T>(promise: Promise<T>): Promise<T> {
    await vi.runAllTimersAsync();
    return promise;
  }

  it('makes SET LOCAL lock_timeout the first statement, ahead of the dedup lock', async () => {
    const order: string[] = [];
    const fake = createFakeTx([[], [stagedRow()], []], (op) => {
      order.push(`${op.root}`);
      return undefined;
    });
    vi.mocked(db.transaction).mockImplementation(((cb: (tx: never) => Promise<unknown>) =>
      cb(fake.tx)) as never);
    vi.mocked(acquireDedupLock).mockImplementation(async () => {
      order.push('dedup-lock');
    });

    await processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS);

    expect(order.slice(0, 2)).toEqual(['execute', 'dedup-lock']);
    const dialect = new PgDialect();
    const set = fake.ops[0]!.steps[0]!.args[0] as Parameters<PgDialect['sqlToQuery']>[0];
    expect(dialect.sqlToQuery(set).sql).toBe("SET LOCAL lock_timeout = '3s'");
  });

  it('retries a lock timeout, and succeeds on the second attempt with the row unmarked', async () => {
    const attempts = failThenRun([withCode('55P03')]);

    const result = await settle(processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS));

    expect(result).toMatchObject({ status: 'PROCESSED', retries: 1 });
    expect(attempts()).toBe(2);
    expect(db.update).not.toHaveBeenCalled();
    expect(vi.mocked(logger.warn).mock.calls[0]![0]).toMatchObject({
      event: 'dedup',
      outcome: 'retry',
      incomingId: 'inc-1',
      code: '55P03',
      attempt: 1,
    });
  });

  it('retries a deadlock victim the same way', async () => {
    const attempts = failThenRun([withCode('40P01')]);
    const result = await settle(processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS));
    expect(result.status).toBe('PROCESSED');
    expect(attempts()).toBe(2);
  });

  it('backs off 250 ms then 1 s (each plus up to half again), releasing the connection while it waits', async () => {
    failThenRun([withCode('55P03'), withCode('55P03'), withCode('55P03')]);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const transaction = vi.mocked(db.transaction);

    const done = processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS);
    await vi.advanceTimersByTimeAsync(0);
    expect(transaction).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(249);
    expect(transaction).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(transaction).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(transaction).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(transaction).toHaveBeenCalledTimes(3);
    const result = await done;
    expect(result.status).toBe('DEFERRED');
    vi.mocked(Math.random).mockRestore();
  });

  it('adds jitter of up to 50 percent to the backoff', async () => {
    failThenRun([withCode('55P03'), withCode('55P03')]);
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    const transaction = vi.mocked(db.transaction);

    const done = processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS);
    await vi.advanceTimersByTimeAsync(250);
    expect(transaction).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(125);
    expect(transaction).toHaveBeenCalledTimes(2);
    await vi.runAllTimersAsync();
    await done;
    vi.mocked(Math.random).mockRestore();
  });

  it('defers after three lock conflicts: DEFERRED, row marked with a fixed note, never FAILED', async () => {
    const steps: RecordedStep[] = [];
    vi.mocked(db.update).mockReturnValue(fakeChain([], steps) as never);
    const attempts = failThenRun([withCode('55P03'), withCode('55P03'), withCode('55P03')]);

    const result = await settle(processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS));

    expect(attempts()).toBe(3);
    expect(result).toMatchObject({
      incomingId: 'inc-1',
      status: 'DEFERRED',
      error: '55P03',
      retries: 2,
    });
    expect(result.deferredBy).toMatchObject({ code: '55P03' });
    const set = steps.find((s) => s.name === 'set')?.args[0];
    expect(set).toEqual({ error: 'Deferred (55P03)' });
    expect(JSON.stringify(set)).not.toContain('secret-value');
    expect(set).not.toHaveProperty('status');
    expect(logger.error).not.toHaveBeenCalled();
    const outcomes = vi
      .mocked(logger.warn)
      .mock.calls.map(([f]) => (f as { outcome: string }).outcome);
    expect(outcomes).toEqual(['retry', 'retry', 'deferred']);
  });

  it.each([
    ['57014', withCode('57014')],
    ['pool_timeout', poolTimeout()],
    ['53300', withCode('53300')],
  ])('defers a %s after one attempt, with no retry in place', async (code, err) => {
    const steps: RecordedStep[] = [];
    vi.mocked(db.update).mockReturnValue(fakeChain([], steps) as never);
    const attempts = failThenRun([err]);

    const result = await settle(processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS));

    expect(attempts()).toBe(1);
    expect(result).toMatchObject({ status: 'DEFERRED', error: code });
    expect(result.retries ?? 0).toBe(0);
    expect(steps.find((s) => s.name === 'set')?.args[0]).toEqual({ error: `Deferred (${code})` });
  });

  it.each(['57P01', '57P02', '08006', '08P01'])(
    'defers a backend that dies mid-transaction (%s) even though the rollback error has no code',
    async (code) => {
      const steps: RecordedStep[] = [];
      vi.mocked(db.update).mockReturnValue(fakeChain([], steps) as never);
      const inner = withCode(code);
      const attempts = dieInCallback(inner);

      const result = await settle(processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS));

      expect(attempts()).toBe(1);
      expect(result).toMatchObject({ status: 'DEFERRED', error: code });
      // The drain's stop error takes its cause from here, so the SQLSTATE reaches last_error.
      expect(result.deferredBy).toBe(inner);
      expect(steps.find((s) => s.name === 'set')?.args[0]).toEqual({ error: `Deferred (${code})` });
      expect(logger.error).not.toHaveBeenCalled();
    },
  );

  it('still marks a permanent error FAILED when the rollback error replaces it', async () => {
    vi.mocked(db.update).mockReturnValue(fakeChain([]) as never);
    const inner = withCode('23505');
    dieInCallback(inner);
    const result = await settle(processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS));
    expect(result.status).toBe('FAILED');
    expect(vi.mocked(logger.error).mock.calls[0]![0]).toMatchObject({ incomingId: 'inc-1' });
    expect((vi.mocked(logger.error).mock.calls[0]![0] as { err: unknown }).err).toBe(inner);
  });

  it('still defers when writing the note fails', async () => {
    vi.mocked(db.update).mockImplementation(() => {
      throw new Error('db down');
    });
    failThenRun([withCode('57014')]);

    const result = await settle(processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS));

    expect(result.status).toBe('DEFERRED');
  });

  it('marks anything else FAILED on the first attempt, as before', async () => {
    const steps: RecordedStep[] = [];
    vi.mocked(db.update).mockReturnValue(fakeChain([], steps) as never);
    const attempts = failThenRun([withCode('23505')]);

    const result = await settle(processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS));

    expect(attempts()).toBe(1);
    expect(result.status).toBe('FAILED');
    expect(steps.find((s) => s.name === 'set')?.args[0]).toMatchObject({ status: 'FAILED' });
  });

  it('fails a record that conflicts once and is then permanently bad', async () => {
    failThenRun([withCode('55P03'), withCode('23505')]);
    const result = await settle(processIncomingEvent('inc-1', DEFAULT_DEDUP_SETTINGS));
    expect(result).toMatchObject({ status: 'FAILED', retries: 1 });
  });
});

describe('drainPending', () => {
  const dialect = new PgDialect();

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(db.update).mockReturnValue(fakeChain([]) as never);
  });

  /** Queues one id list per pick (the select), in order; picks after the queue is empty return nothing. */
  function queuePicks(...batches: string[][]) {
    const queue = batches.map((ids) => ids.map((id) => ({ id })));
    vi.mocked(db.select).mockImplementation((() =>
      fakeChain(() => queue.shift() ?? [], [])) as never);
  }

  /** Scripts processIncomingEvent through db.transaction: one outcome per call, in order. */
  function outcomes(...list: Array<'ok' | 'skip' | 'bad' | unknown>) {
    const queue = [...list];
    vi.mocked(db.transaction).mockImplementation((async () => {
      const next = queue.shift();
      if (next === 'ok') return { incomingId: 'x', status: 'PROCESSED' };
      if (next === 'skip') return { incomingId: 'x', status: 'SKIPPED' };
      if (next === 'bad') throw new Error('Invalid incoming event: missing title');
      throw next;
    }) as never);
  }

  it('tallies outcomes, and stops on a pass that picks nothing', async () => {
    queuePicks(['a', 'b', 'c'], [], [], []);
    outcomes('ok', 'bad', 'skip');

    const tally = await drainPending(10);

    expect(tally).toMatchObject({ processed: 1, failed: 1, skipped: 1, deferred: 0, retries: 0 });
    expect(db.transaction).toHaveBeenCalledTimes(3);
  });

  it('returns zeros when nothing is pending', async () => {
    queuePicks();
    expect(await drainPending()).toMatchObject({
      processed: 0,
      failed: 0,
      skipped: 0,
      deferred: 0,
    });
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('keeps going past a batch of only skipped rows while rows are still being picked', async () => {
    queuePicks(['a'], ['b'], [], [], []);
    outcomes('skip', 'ok');
    const tally = await drainPending(1);
    expect(tally).toMatchObject({ processed: 1, skipped: 1 });
  });

  it('excludes every id it has picked, whatever its outcome, as one uuid[] parameter', async () => {
    const batches = [['a', 'b'], ['c'], [], [], []].map((ids) => ids.map((id) => ({ id })));
    const recorded: unknown[][] = [];
    vi.mocked(db.select).mockImplementation((() => {
      const steps: Array<{ name: string; args: unknown[] }> = [];
      const chain = fakeChain(() => batches.shift() ?? [], steps);
      recorded.push(steps as never);
      return chain;
    }) as never);
    outcomes('ok', 'bad', 'ok', 'ok');

    await drainPending(2);

    const wheresOf = recorded.map((steps) => {
      const where = (steps as Array<{ name: string; args: unknown[] }>).find(
        (s) => s.name === 'where',
      );
      return dialect.sqlToQuery(where!.args[0] as never);
    });
    expect(wheresOf[0]!.sql).toContain('<> ALL(');
    expect(wheresOf[0]!.sql).toContain('::uuid[]');
    expect(wheresOf[0]!.params).toContainEqual([]);
    expect(wheresOf[1]!.params).toContainEqual(['a', 'b']);
    expect(wheresOf[2]!.params).toContainEqual(['a', 'b', 'c']);
    // One parameter for the whole set, not one per id.
    expect(wheresOf[2]!.sql).not.toMatch(/\$\d+, \$\d+/);
  });

  it('does not pick a row again in the same run even when recording its failure failed', async () => {
    // markFailed's write throws, so the row would still be PENDING in the database.
    vi.mocked(db.update).mockImplementation(() => {
      throw new Error('db down');
    });
    const picks: string[][] = [['a'], ['b'], [], [], []];
    const seenExclusions: unknown[] = [];
    vi.mocked(db.select).mockImplementation((() => {
      const steps: Array<{ name: string; args: unknown[] }> = [];
      const chain = fakeChain(() => {
        const where = steps.find((s) => s.name === 'where');
        seenExclusions.push(new PgDialect().sqlToQuery(where!.args[0] as never).params);
        return (picks.shift() ?? []).map((id) => ({ id }));
      }, steps);
      return chain;
    }) as never);
    outcomes('bad', 'bad');

    const tally = await drainPending(1);

    expect(tally.failed).toBe(2);
    expect(db.transaction).toHaveBeenCalledTimes(2);
    expect(seenExclusions[1]).toContainEqual(['a']);
  });

  it('runs the unmarked pass first, then rows already marked as deferred', async () => {
    const wheres: string[] = [];
    const batches = [['fresh'], [], ['old'], []].map((ids) => ids.map((id) => ({ id })));
    vi.mocked(db.select).mockImplementation((() => {
      const steps: Array<{ name: string; args: unknown[] }> = [];
      return fakeChain(() => {
        const where = steps.find((s) => s.name === 'where');
        wheres.push(new PgDialect().sqlToQuery(where!.args[0] as never).sql);
        return batches.shift() ?? [];
      }, steps);
    }) as never);
    outcomes('ok', 'ok');

    await drainPending(5);

    expect(wheres).toHaveLength(4);
    expect(wheres[0]).toContain('"error" is null');
    expect(wheres[1]).toContain('"error" is null');
    expect(wheres[2]).toContain('"error" is not null');
    expect(wheres[3]).toContain('"error" is not null');
  });

  it('throws DedupDrainStoppedError after three deferrals in a row, keeping the cause', async () => {
    queuePicks(['a', 'b', 'c', 'd', 'e']);
    const cause = withCode('55P03');
    outcomes(cause, cause, cause, cause, cause, cause, cause, cause, cause);
    vi.useFakeTimers();
    const tally = newDrainTally();

    const failure = drainPending(10, tally).then(
      () => undefined,
      (err: unknown) => err,
    );
    await vi.runAllTimersAsync();
    const err = await failure;
    vi.useRealTimers();

    expect(err).toBeInstanceOf(DedupDrainStoppedError);
    expect((err as DedupDrainStoppedError).cause).toBe(cause);
    expect((err as Error).message).not.toContain('secret-value');
    expect(tally.deferred).toBe(3);
    expect(db.transaction).toHaveBeenCalledTimes(9);
  });

  it('resets the breaker on any outcome that is not a deferral', async () => {
    queuePicks(['a', 'b', 'c', 'd', 'e', 'f', 'g'], [], [], []);
    const timeout = withCode('57014');
    outcomes(timeout, timeout, 'ok', timeout, timeout, 'skip', timeout);

    const tally = await drainPending(10);

    expect(tally).toMatchObject({ processed: 1, skipped: 1, deferred: 5 });
  });

  it('ends the marked pass quietly when three marked rows in a row are deferred', async () => {
    queuePicks([], ['a', 'b', 'c', 'd'], [], []);
    const timeout = withCode('57014');
    outcomes(timeout, timeout, timeout);

    const tally = await drainPending(10);

    expect(tally.deferred).toBe(3);
    // The fourth marked row is not attempted in this run.
    expect(db.transaction).toHaveBeenCalledTimes(3);
  });

  it('runs each pass with its own breaker', async () => {
    queuePicks(['a', 'b'], [], ['c', 'd'], []);
    const timeout = withCode('57014');
    // Two deferrals end the first pass, two more start the second: four in total, never three in a row in one pass.
    outcomes(timeout, timeout, timeout, timeout);

    const tally = await drainPending(10);

    expect(tally.deferred).toBe(4);
  });

  it('counts deferrals by code', async () => {
    queuePicks(['a', 'b'], [], [], []);
    outcomes(withCode('57014'), poolTimeout());
    const tally = await drainPending(10);
    expect(tally.deferredByCode).toEqual(
      new Map([
        ['57014', 1],
        ['pool_timeout', 1],
      ]),
    );
  });
});
