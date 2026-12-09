import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../src/db/client', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    transaction: vi.fn(),
    execute: vi.fn(),
  },
}));
vi.mock('../../../src/modules/admin/sync.service', () => ({ syncTicketmaster: vi.fn() }));
vi.mock('../../../src/modules/artists/ingestion.service', () => ({ ingestBySpotifyId: vi.fn() }));
vi.mock('../../../src/modules/notifications/notification-triggers', () => ({}));

import { db } from '../../../src/db/client';
import { handlers } from '../../../src/jobs/poller';
import {
  handleLoginThrottlePrune,
  PRUNE_BATCH_SIZE,
} from '../../../src/jobs/handlers/login-throttle-prune';
import { logger } from '../../../src/utils/logger';
import { installFakeDbTrappingPool, type RecordedOp } from '../../helpers/fake-db';

// P-LT.3 (architecture/design-login-throttling.md R4.9.2 as amended by R4.16, 5.7): three batched
// deletes, each repeated while a batch picked a full PRUNE_BATCH_SIZE. The SQL itself is proved
// against real Postgres (tests/realdb/login-throttle-prune.test.ts); this file covers the loop, the
// log, the error path, the statement text, the transaction shape and the registration.

const dialect = new PgDialect();
const MESSAGE = { jobType: 'login-throttle-prune', scheduledAt: '2026-12-08T05:00:00Z' };

type Table = 'login_throttle' | 'device_trust_grants' | 'device_enrolments';
interface Counts {
  picked: number;
  deleted: number;
}

const queryOf = (op: RecordedOp) => dialect.sqlToQuery(op.steps[0]!.args[0] as never);
const sqlOf = (op: RecordedOp): string => queryOf(op).sql.replace(/\s+/g, ' ');

const isBatch = (op: RecordedOp): boolean => /^\s*with picked as materialized/i.test(sqlOf(op));
const tableOfBatch = (op: RecordedOp): Table => {
  const m = /delete from "?(\w+)"?/i.exec(sqlOf(op));
  return m![1] as Table;
};

/** Each table's batches answer these counts in order; once a list runs out, `rest` (default 0/0). */
function install(
  plan: Partial<Record<Table, Counts[]>>,
  rest: Partial<Record<Table, Counts>> = {},
) {
  const left = {
    login_throttle: [...(plan.login_throttle ?? [])],
    device_trust_grants: [...(plan.device_trust_grants ?? [])],
    device_enrolments: [...(plan.device_enrolments ?? [])],
  };
  const calls: Record<Table, number> = {
    login_throttle: 0,
    device_trust_grants: 0,
    device_enrolments: 0,
  };
  return installFakeDbTrappingPool(db as never, [], (op) => {
    if (!isBatch(op)) return { rowCount: null, rows: [] };
    const t = tableOfBatch(op);
    if (++calls[t] > 50) throw new Error('runaway loop');
    return { rows: [left[t].shift() ?? rest[t] ?? { picked: 0, deleted: 0 }] };
  });
}

const batchesOf = (ops: RecordedOp[], table: Table) =>
  ops.filter((op) => isBatch(op) && tableOfBatch(op) === table);
const c = (picked: number, deleted: number = picked): Counts => ({ picked, deleted });

describe('handleLoginThrottlePrune', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('U1: repeats while a batch picked 5,000, whatever it deleted, and stops at the first short pick', async () => {
    const { ops } = install({
      login_throttle: [c(5000, 4999), c(5000), c(120)],
      device_trust_grants: [c(5000, 0), c(7)],
      device_enrolments: [c(0)],
    });
    vi.spyOn(logger, 'info').mockImplementation(() => logger);

    await handleLoginThrottlePrune(MESSAGE);

    expect(PRUNE_BATCH_SIZE).toBe(5000);
    expect(batchesOf(ops, 'login_throttle')).toHaveLength(3);
    expect(batchesOf(ops, 'device_trust_grants')).toHaveLength(2);
    expect(batchesOf(ops, 'device_enrolments')).toHaveLength(1);
  });

  it('U2: ends at the first short pick while rows keep ageing in', async () => {
    const { ops } = install({ login_throttle: [c(5000), c(5000)] }, { login_throttle: c(1) });
    vi.spyOn(logger, 'info').mockImplementation(() => logger);

    await handleLoginThrottlePrune(MESSAGE);

    expect(batchesOf(ops, 'login_throttle')).toHaveLength(3);
  });

  it('U5: runs one batch per table when nothing is eligible', async () => {
    const { ops } = install({});
    vi.spyOn(logger, 'info').mockImplementation(() => logger);

    await handleLoginThrottlePrune(MESSAGE);

    expect(ops.filter(isBatch)).toHaveLength(3);
  });

  it('U3: logs the sum of deleted (not picked) per table, and nothing else about the rows', async () => {
    install({
      login_throttle: [c(5000, 4999), c(5000), c(120)],
      device_trust_grants: [c(5000, 4998), c(7)],
      device_enrolments: [c(3)],
    });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);

    await handleLoginThrottlePrune(MESSAGE);

    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]![0]).toEqual({
      event: 'login_throttle_prune',
      outcome: 'done',
      deleted: { throttle: 10119, grants: 5005, enrolments: 3 },
    });
  });

  it('U4: batches each statement through tx, with a local statement_timeout, and never takes the session lock', async () => {
    // The trapping fake throws if db.execute is called inside a transaction callback.
    const { ops } = install({ login_throttle: [c(5000), c(1)] });
    vi.spyOn(logger, 'info').mockImplementation(() => logger);

    await handleLoginThrottlePrune(MESSAGE);

    const texts = ops.map(sqlOf);
    expect(ops.filter(isBatch)).toHaveLength(4);
    expect(texts.some((t) => /pg_advisory/i.test(t))).toBe(false);
    expect(vi.mocked(db.transaction)).toHaveBeenCalledTimes(ops.filter(isBatch).length);
    texts.forEach((t, i) => {
      if (/^\s*with picked/i.test(t))
        expect(texts[i - 1]).toMatch(/set local statement_timeout = '60s'$/i);
    });
  });

  it('U6: one statement shape per table; inner and outer cutoffs come from one fragment', async () => {
    const { ops } = install({});
    vi.spyOn(logger, 'info').mockImplementation(() => logger);

    await handleLoginThrottlePrune(MESSAGE);

    const keys: Record<Table, { key: string; column: string }> = {
      login_throttle: { key: 'key_hash', column: 'last_failure_at' },
      device_trust_grants: { key: 'user_id', column: 'newer_at' },
      device_enrolments: { key: 'code_hash', column: 'expires_at' },
    };
    const batches = ops.filter(isBatch);
    expect(batches).toHaveLength(3);
    for (const op of batches) {
      const q = queryOf(op);
      const text = q.sql
        .replace(/\$(\d+)/g, (_m, k: string) => JSON.stringify(q.params[Number(k) - 1]))
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
      const { key, column } = keys[tableOfBatch(op)];
      const table = tableOfBatch(op);
      const innerHead = `with picked as materialized ( select "${key}" from "${table}" where `;
      const inner = text.slice(text.indexOf(innerHead) + innerHead.length, text.indexOf(' limit '));
      const outerHead = `delete from "${table}" where `;
      const outerTail = ` and "${key}" = any(array(select "${key}" from picked))`;
      const outerAt = text.indexOf(outerHead);
      const outer = text.slice(outerAt + outerHead.length, text.indexOf(outerTail));
      expect(text.startsWith(innerHead), text).toBe(true);
      expect(outerAt, text).toBeGreaterThan(-1);
      expect(text.indexOf(outerTail), text).toBeGreaterThan(-1);
      expect(inner).toBe(outer);
      expect(inner).toContain(`${column} <`);
      expect(text).not.toContain(' in (select ');
      expect(text).toContain(' limit 5000');
      expect(text).toContain('(select count(*) from picked)::int as picked');
      expect(text).toContain('(select count(*) from gone)::int as deleted');
    }
  });

  it('U7: throws when a statement fails, so SQS redelivers, and logs no "done"', async () => {
    install({});
    vi.mocked(db.transaction).mockRejectedValue(new Error('connection terminated'));
    const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);

    await expect(handleLoginThrottlePrune(MESSAGE)).rejects.toThrow('connection terminated');
    expect(info).not.toHaveBeenCalled();
  });

  it.each([
    ['no row', { rows: [] }],
    ['a string count', { rows: [{ picked: '5000', deleted: 5000 }] }],
    ['a missing count', { rows: [{ picked: 5000 }] }],
  ])('U8: throws on a batch result without integer counts (%s)', async (_name, result) => {
    let calls = 0;
    installFakeDbTrappingPool(db as never, [], (op) => {
      if (!isBatch(op)) return { rowCount: null, rows: [] };
      if (++calls > 50) throw new Error('runaway loop');
      return result;
    });
    const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);

    await expect(handleLoginThrottlePrune(MESSAGE)).rejects.toThrow('no integer counts');
    expect(info).not.toHaveBeenCalled();
  });
});

describe('registration', () => {
  it("routes 'login-throttle-prune' to the handler", () => {
    expect(handlers['login-throttle-prune']).toBe(handleLoginThrottlePrune);
  });
});
