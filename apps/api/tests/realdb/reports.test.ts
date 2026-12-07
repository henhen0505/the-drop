import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import supertest from 'supertest';
import { createApp } from '../../src/app';
import { db, pool } from '../../src/db/client';
import { eventReports } from '../../src/db/schema/reports';
import { users } from '../../src/db/schema/users';
import { getAdminUser } from '../../src/modules/admin/admin-user.service';
import { signAccessToken } from '../../src/modules/auth/auth.service';
import { createReport } from '../../src/modules/reports/report.service';
import {
  ConflictError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../src/utils/errors';
import { pgErrorCode, pgErrorConstraint } from '../../src/utils/pg-error';
import {
  cleanupReportRows,
  holdRowLock,
  makeEvent,
  makeUser,
  openTx,
  pollCount,
  seedReport,
  settle,
  started,
  waitForWaiterOn,
  within,
} from './reports-harness';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). Migration 0014 (event_reports) and the
// report create path: the migration batch, the constraints and trigger, and the races the unit tests only
// see as mocked error objects. Rows are tagged with the harness PREFIX and deleted afterwards.

const MIGRATIONS = path.resolve(__dirname, '../../src/db/migrations');

interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}
const journal = JSON.parse(
  fs.readFileSync(path.join(MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
) as { entries: JournalEntry[] } & Record<string, unknown>;
const entry0014 = journal.entries.find((e) => e.tag === '0014_event_reports');
if (!entry0014) throw new Error('0014_event_reports is not in the journal');
const ENTRY_0014: JournalEntry = entry0014;
/** drizzle's migrator records sha256 of the whole .sql file. */
const hashOf = (tag: string) =>
  createHash('sha256')
    .update(fs.readFileSync(path.join(MIGRATIONS, `${tag}.sql`)).toString())
    .digest('hex');

/** A fresh, empty database in the same server (name derived from the lane's, so it contains "test"). */
async function withScratchDatabase(label: string, fn: (scratch: Pool) => Promise<void>) {
  const { rows } = await pool.query<{ name: string }>('SELECT current_database() AS name');
  const name = `${rows[0]!.name}_${label}_${randomUUID().slice(0, 8)}`;
  await pool.query(`CREATE DATABASE "${name}"`);
  const url = new URL(process.env.DATABASE_URL!);
  url.pathname = `/${name}`;
  const scratch = new Pool({ connectionString: url.toString(), max: 2 });
  try {
    await fn(scratch);
  } finally {
    await scratch.end();
    await pool.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  }
}

const migrationRows = async (scratch: Pool) =>
  (
    await scratch.query<{ n: number; xacts: number }>(
      'SELECT count(*)::int AS n, count(DISTINCT xmin::text)::int AS xacts FROM drizzle.__drizzle_migrations',
    )
  ).rows[0];

/** Raw insert into event_reports; resolves undefined on success, or the driver error. */
function insertRaw(columns: Record<string, unknown>) {
  const names = Object.keys(columns);
  return pool
    .query(
      `INSERT INTO event_reports (${names.join(', ')}, event_snapshot) ` +
        `VALUES (${names.map((_, i) => `$${i + 1}`).join(', ')}, '{}'::jsonb)`,
      Object.values(columns),
    )
    .then(
      () => undefined,
      (e: unknown) => e as { code?: string; constraint?: string },
    );
}

async function reportRow(id: string) {
  const [row] = await db.select().from(eventReports).where(eq(eventReports.id, id));
  if (!row) throw new Error('report vanished');
  return row;
}

const reportsBy = (reporterId: string) =>
  db.select().from(eventReports).where(eq(eventReports.reporterId, reporterId));

afterEach(async () => {
  await cleanupReportRows();
});

afterAll(async () => {
  await pool.end();
});

describe('migration 0014', () => {
  it('applies in one pending batch with 0000-0013 on an empty database, and the lane runs this file', async () => {
    await withScratchDatabase('m14batch', async (scratch) => {
      await migrate(drizzle(scratch), { migrationsFolder: MIGRATIONS });
      // One inserting transaction for every row: the migrator ran the whole batch in one transaction.
      expect(await migrationRows(scratch)).toEqual({ n: journal.entries.length, xacts: 1 });
      const { rows } = await scratch.query<{ hash: string }>(
        'SELECT hash FROM drizzle.__drizzle_migrations WHERE created_at = $1',
        [ENTRY_0014.when],
      );
      expect(rows.map((r) => r.hash)).toEqual([hashOf(ENTRY_0014.tag)]);
      const {
        rows: [table],
      } = await scratch.query<{ t: string | null }>(
        "SELECT to_regclass('event_reports')::text AS t",
      );
      expect(table?.t).toBe('event_reports');
    });

    // The lane's own database was migrated from this exact 0014 file.
    const { rows } = await pool.query<{ hash: string }>(
      'SELECT hash FROM drizzle.__drizzle_migrations WHERE created_at = $1',
      [ENTRY_0014.when],
    );
    expect(rows.map((r) => r.hash)).toEqual([hashOf(ENTRY_0014.tag)]);
  });

  it('applies alone, in its own transaction, on a database already at 0013 that holds data', async () => {
    const upTo13 = { ...journal, entries: journal.entries.filter((e) => e.idx < ENTRY_0014.idx) };
    expect(upTo13.entries).toHaveLength(ENTRY_0014.idx);
    // Folders holding the journal up to (and including) a given idx, so later migrations can't join in.
    const folders: string[] = [];
    const folderUpTo = (last: number) => {
      const subset = { ...journal, entries: journal.entries.filter((e) => e.idx <= last) };
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `realdb-upto-${last}-`));
      folders.push(dir);
      fs.mkdirSync(path.join(dir, 'meta'));
      fs.writeFileSync(path.join(dir, 'meta', '_journal.json'), JSON.stringify(subset));
      for (const e of subset.entries) {
        fs.copyFileSync(path.join(MIGRATIONS, `${e.tag}.sql`), path.join(dir, `${e.tag}.sql`));
      }
      return dir;
    };
    const folder = folderUpTo(ENTRY_0014.idx - 1);
    const folder14 = folderUpTo(ENTRY_0014.idx);
    try {
      await withScratchDatabase('m14alone', async (scratch) => {
        await migrate(drizzle(scratch), { migrationsFolder: folder });
        expect(await migrationRows(scratch)).toEqual({ n: upTo13.entries.length, xacts: 1 });

        const {
          rows: [user],
        } = await scratch.query<{ id: string }>(
          "INSERT INTO users (email, display_name) VALUES ('m14@example.test', 'm14') RETURNING id",
        );
        const {
          rows: [event],
        } = await scratch.query<{ id: string }>(
          "INSERT INTO events (title, slug, starts_at) VALUES ('m14', 'm14', '2031-01-01T00:00:00Z') RETURNING id",
        );
        await scratch.query(
          "INSERT INTO user_event_states (user_id, event_id, state) VALUES ($1, $2, 'GOING')",
          [user!.id, event!.id],
        );

        await migrate(drizzle(scratch), { migrationsFolder: folder14 });
        expect(await migrationRows(scratch)).toEqual({ n: ENTRY_0014.idx + 1, xacts: 2 });
        // 0014's row is the only one written by its transaction.
        const {
          rows: [alone],
        } = await scratch.query<{ n: number }>(
          'SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations ' +
            'WHERE xmin = (SELECT xmin FROM drizzle.__drizzle_migrations WHERE created_at = $1)',
          [ENTRY_0014.when],
        );
        expect(alone?.n).toBe(1);
        // The existing rows are usable from the new table.
        await scratch.query(
          "INSERT INTO event_reports (event_id, reporter_id, reason, event_snapshot) VALUES ($1, $2, 'SPAM', '{}')",
          [event!.id, user!.id],
        );
      });
    } finally {
      for (const dir of folders) fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('migration 0014 constraints', () => {
  it('allows one OPEN report per reporter per event, and another once the first is RESOLVED or DISMISSED', async () => {
    const reporter = await makeUser();
    const other = await makeUser();
    const event = await makeEvent();
    const elsewhere = await makeEvent();
    const open = { event_id: event, reporter_id: reporter, reason: 'WRONG_VENUE' };

    expect(await insertRaw(open)).toBeUndefined();
    const dup = await insertRaw(open);
    expect(pgErrorCode(dup)).toBe('23505');
    expect(dup).toMatchObject({ constraint: 'uq_event_reports_open_per_reporter' });
    // The index is per reporter and per event.
    expect(await insertRaw({ ...open, reporter_id: other })).toBeUndefined();
    expect(await insertRaw({ ...open, event_id: elsewhere })).toBeUndefined();

    await pool.query(
      "UPDATE event_reports SET status = 'RESOLVED', resolution = 'EVENT_UPDATED', reviewed_at = now() " +
        "WHERE event_id = $1 AND reporter_id = $2 AND status = 'OPEN'",
      [event, reporter],
    );
    expect(await insertRaw(open)).toBeUndefined();
    await pool.query(
      "UPDATE event_reports SET status = 'DISMISSED', reviewed_at = now() " +
        "WHERE event_id = $1 AND reporter_id = $2 AND status = 'OPEN'",
      [event, reporter],
    );
    expect(await insertRaw(open)).toBeUndefined();
    expect(await reportsBy(reporter)).toHaveLength(4);
  });

  it('chk_event_reports_state rejects every invalid status/resolution/reviewed_at combination', async () => {
    const reporter = await makeUser();
    const event = await makeEvent();
    const base = { event_id: event, reporter_id: reporter, reason: 'SPAM' };
    const at = new Date('2031-01-01T00:00:00Z');

    const invalid: Record<string, unknown>[] = [
      { status: 'OPEN', resolution: 'ALREADY_FIXED' },
      { status: 'OPEN', reviewed_at: at },
      { status: 'RESOLVED', reviewed_at: at },
      { status: 'RESOLVED', resolution: 'ALREADY_FIXED' },
      { status: 'DISMISSED', resolution: 'ALREADY_FIXED', reviewed_at: at },
      { status: 'DISMISSED' },
    ];
    for (const columns of invalid) {
      const err = await insertRaw({ ...base, ...columns });
      expect({ columns, code: pgErrorCode(err), constraint: pgErrorConstraint(err) }).toEqual({
        columns,
        code: '23514',
        constraint: 'chk_event_reports_state',
      });
    }

    expect(await insertRaw(base)).toBeUndefined();
    expect(
      await insertRaw({
        ...base,
        status: 'RESOLVED',
        resolution: 'ALREADY_FIXED',
        reviewed_at: at,
      }),
    ).toBeUndefined();
    expect(await insertRaw({ ...base, status: 'DISMISSED', reviewed_at: at })).toBeUndefined();
  });

  it('chk_event_reports_other and chk_event_reports_duplicate reject their bad rows', async () => {
    const reporter = await makeUser();
    const event = await makeEvent();
    const target = await makeEvent();
    const base = { event_id: event, reporter_id: reporter };

    const noDetails = await insertRaw({ ...base, reason: 'OTHER' });
    expect(pgErrorCode(noDetails)).toBe('23514');
    expect(noDetails).toMatchObject({ constraint: 'chk_event_reports_other' });

    const wrongReason = await insertRaw({
      ...base,
      reason: 'WRONG_VENUE',
      duplicate_of_event_id: target,
    });
    expect(pgErrorCode(wrongReason)).toBe('23514');
    expect(wrongReason).toMatchObject({ constraint: 'chk_event_reports_duplicate' });

    const self = await insertRaw({ ...base, reason: 'DUPLICATE', duplicate_of_event_id: event });
    expect(pgErrorCode(self)).toBe('23514');
    expect(self).toMatchObject({ constraint: 'chk_event_reports_duplicate' });

    // The valid neighbours of each (one OPEN row per reporter, so each goes in RESOLVED but the last).
    const closed = { status: 'RESOLVED', resolution: 'ALREADY_FIXED', reviewed_at: new Date() };
    expect(
      await insertRaw({ ...base, ...closed, reason: 'OTHER', details: 'a real reason' }),
    ).toBeUndefined();
    expect(await insertRaw({ ...base, ...closed, reason: 'DUPLICATE' })).toBeUndefined();
    expect(
      await insertRaw({ ...base, reason: 'DUPLICATE', duplicate_of_event_id: target }),
    ).toBeUndefined();
  });

  it('trg_event_reports_updated_at overwrites updated_at on every UPDATE', async () => {
    const reporter = await makeUser();
    const id = await seedReport({ eventId: await makeEvent(), reporterId: reporter });

    const {
      rows: [trigger],
    } = await pool.query<{ def: string }>(
      'SELECT pg_get_triggerdef(oid) AS def FROM pg_trigger ' +
        "WHERE tgrelid = 'event_reports'::regclass AND tgname = 'trg_event_reports_updated_at'",
    );
    expect(trigger?.def).toContain('BEFORE UPDATE ON public.event_reports FOR EACH ROW');
    expect(trigger?.def).toContain('EXECUTE FUNCTION set_updated_at()');

    // An explicit old value does not survive: the trigger stamps now().
    await pool.query(
      "UPDATE event_reports SET updated_at = '2020-01-01T00:00:00Z', details = 'edited' WHERE id = $1",
      [id],
    );
    const row = await reportRow(id);
    expect(row.details).toBe('edited');
    expect(row.updatedAt.getTime()).toBeGreaterThan(Date.parse('2021-01-01T00:00:00Z'));
  });

  it('foreign keys: event NO ACTION fails a delete loudly and keeps every report; a duplicate target is SET NULL', async () => {
    const { rows: actions } = await pool.query<{ conname: string; confdeltype: string }>(
      "SELECT conname, confdeltype FROM pg_constraint WHERE conrelid = 'event_reports'::regclass AND contype = 'f'",
    );
    expect(Object.fromEntries(actions.map((r) => [r.conname, r.confdeltype]))).toEqual({
      event_reports_event_id_events_id_fk: 'a',
      event_reports_reporter_id_users_id_fk: 'c',
      event_reports_duplicate_of_event_id_events_id_fk: 'n',
      event_reports_reviewed_by_users_id_fk: 'n',
    });

    const reporter = await makeUser();
    const other = await makeUser();
    const reported = await makeEvent();
    const named = await makeEvent();
    const third = await makeEvent();
    const ids = [
      await seedReport({ eventId: reported, reporterId: reporter }),
      await seedReport({ eventId: reported, reporterId: other, status: 'RESOLVED' }),
    ];
    const pointer = await seedReport({
      eventId: third,
      reporterId: reporter,
      reason: 'DUPLICATE',
      duplicateOfEventId: named,
    });

    const err = await pool.query('DELETE FROM events WHERE id = $1', [reported]).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgErrorCode(err)).toBe('23503');
    expect(pgErrorConstraint(err)).toBe('event_reports_event_id_events_id_fk');
    for (const id of ids) expect((await reportRow(id)).eventId).toBe(reported);

    await pool.query('DELETE FROM events WHERE id = $1', [named]);
    expect((await reportRow(pointer)).duplicateOfEventId).toBeNull();
  });
});

describe('createReport against real Postgres', () => {
  it('stores the snapshot and runs the pre-checks: DRAFT event 404, DRAFT target 400, second OPEN 409', async () => {
    const reporter = await makeUser();
    const event = await makeEvent();
    const draft = await makeEvent('DRAFT');

    const view = await createReport(reporter, event, {
      reason: 'WRONG_LINEUP',
      details: 'Headliner changed',
    });
    const row = await reportRow(view.id);
    expect(row).toMatchObject({
      eventId: event,
      reporterId: reporter,
      reason: 'WRONG_LINEUP',
      details: 'Headliner changed',
      status: 'OPEN',
      resolution: null,
      reviewedAt: null,
    });
    expect(row.eventSnapshot).toMatchObject({
      startsAt: '2031-03-01T02:00:00.000Z',
      status: 'PUBLISHED',
      venueId: null,
      venueName: null,
    });

    const again = await createReport(reporter, event, { reason: 'SPAM' }).catch((e: unknown) => e);
    expect(again).toBeInstanceOf(ConflictError);
    expect((again as ConflictError).details).toEqual({ reportId: view.id });

    const onDraft = await createReport(reporter, draft, { reason: 'SPAM' }).catch(
      (e: unknown) => e,
    );
    expect(onDraft).toBeInstanceOf(NotFoundError);

    const draftTarget = await createReport(reporter, await makeEvent(), {
      reason: 'DUPLICATE',
      duplicateOfEventId: draft,
    }).catch((e: unknown) => e);
    expect(draftTarget).toBeInstanceOf(ValidationError);
    expect((draftTarget as ValidationError).details).toEqual({ field: 'duplicateOfEventId' });
    expect(await reportsBy(reporter)).toHaveLength(1);
  });

  // Kill-line: report.service.ts:95, the OPEN_REPORT_UNIQUE branch of mapCreateError (the loser would 500).
  it('two identical creates that both pass the pre-check: one 201, one 409 naming the winner', async () => {
    const reporter = await makeUser();
    const event = await makeEvent();

    // SHARE on the table lets both creates run their reads and pre-checks, then parks both INSERTs (ROW
    // EXCLUSIVE) side by side, so both have seen "no open report" before either writes.
    const gate = await openTx();
    await gate.client.query('LOCK TABLE event_reports IN SHARE MODE');
    let a: Promise<unknown> | undefined;
    let b: Promise<unknown> | undefined;
    try {
      a = started(createReport(reporter, event, { reason: 'SPAM' }));
      b = started(createReport(reporter, event, { reason: 'SPAM' }));
      await pollCount(
        'SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))',
        [gate.pid],
        2,
        'both inserts parked on the table lock',
      );
      await gate.abandon();
      await within(Promise.allSettled([a, b]), 10_000, 'both creates');
    } finally {
      await gate.abandon();
      await Promise.allSettled([a, b]);
    }

    const outcomes = [await settle(a!), await settle(b!)];
    const won = outcomes.filter((o) => o.ok);
    const lost = outcomes.filter((o) => !o.ok);
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    const winner = (won[0] as { value: { id: string } }).value;
    const loser = (lost[0] as { error: unknown }).error;
    expect(loser).toBeInstanceOf(ConflictError);
    expect((loser as ConflictError).details).toEqual({ reportId: winner.id });
    expect(await reportsBy(reporter)).toHaveLength(1);
  });

  // Kill-line: report.service.ts:113, the REPORTER_FK branch (a raw 23503 would 500; dropping the
  // constraint-name checks would turn it into the event 404).
  it('a reporter whose account is gone gets a 401, not the event 404 and not a 500', async () => {
    const reporter = await makeUser();
    const event = await makeEvent();
    await db.delete(users).where(eq(users.id, reporter));

    const err = await createReport(reporter, event, { reason: 'SPAM' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(await reportsBy(reporter)).toHaveLength(0);
  });

  // R14. Kill-line: the global NUL check (rejectNulInput in app.ts / validate.ts) answers this
  // first; the report schema's own refine on details is guarded by its unit test.
  it('details containing NUL: Postgres itself refuses it, so the API answers 400 before the insert', async () => {
    const reporter = await makeUser();
    const event = await makeEvent();
    const nul = String.fromCharCode(0);

    // Direct insert: Postgres text cannot hold U+0000.
    const raw = await insertRaw({
      event_id: event,
      reporter_id: reporter,
      reason: 'OTHER',
      details: `before${nul}after the NUL`,
    });
    expect(pgErrorCode(raw)).toBe('22021');

    const token = signAccessToken({ sub: reporter, email: 'r@example.test', role: 'USER' });
    const res = await supertest(createApp())
      .post(`/api/v1/events/${event}/reports`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'OTHER', details: `before${nul}after the NUL` });

    expect({ status: res.status, code: res.body?.error?.code }).toEqual({
      status: 400,
      code: 'VALIDATION_ERROR',
    });
    expect(JSON.stringify(res.body.error.details)).toContain('details');
    expect(await reportsBy(reporter)).toHaveLength(0);
  });

  // R15: an observation, no kill-line. Which FK check does a report insert run first?
  // FK triggers fire in name (oid) order, which follows the order 0014 creates the constraints. A
  // pg_dump/restore recreates them alphabetically and flips this order, so a failure here on a
  // restored database is not a regression. No code relies on the order: errors map by constraint name.
  it('a report insert checks event_id before duplicate_of_event_id (trigger name order)', async () => {
    const reporter = await makeUser();
    const event = await makeEvent();
    const target = await makeEvent();

    // RI check triggers fire in name order; their names carry the constraint OID, i.e. creation order in 0014.
    const { rows: order } = await pool.query<{ conname: string }>(
      'SELECT c.conname FROM pg_trigger t JOIN pg_constraint c ON c.oid = t.tgconstraint ' +
        "WHERE t.tgrelid = 'event_reports'::regclass AND t.tgfoid = 'pg_catalog.\"RI_FKey_check_ins\"'::regproc " +
        'ORDER BY t.tgname',
    );
    expect(order.map((r) => r.conname)).toEqual([
      'event_reports_event_id_events_id_fk',
      'event_reports_reporter_id_users_id_fk',
      'event_reports_duplicate_of_event_id_events_id_fk',
      'event_reports_reviewed_by_users_id_fk',
    ]);

    const onEvent = await holdRowLock('events', event);
    const onTarget = await holdRowLock('events', target);
    let create: Promise<unknown> | undefined;
    try {
      create = started(
        createReport(reporter, event, { reason: 'DUPLICATE', duplicateOfEventId: target }),
      );
      await waitForWaiterOn(onEvent.pid);
      const blockers = async () =>
        (
          await pool.query<{ pids: number[] }>(
            'SELECT pg_blocking_pids(pid) AS pids FROM pg_stat_activity ' +
              'WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0',
          )
        ).rows.map((r) => r.pids);
      expect(await blockers()).toEqual([[onEvent.pid]]); // waiting on the reported event, not the target
      await onEvent.commit();
      await waitForWaiterOn(onTarget.pid);
      expect(await blockers()).toEqual([[onTarget.pid]]);
      await onTarget.commit();
      await within(create, 10_000, 'create');
    } finally {
      await onEvent.abandon();
      await onTarget.abandon();
      await Promise.allSettled([create]);
    }
    expect(await reportsBy(reporter)).toHaveLength(1);
  });
});

describe('getAdminUser report counts', () => {
  it('counts the reports a user filed by status, and only theirs', async () => {
    const reporter = await makeUser();
    const other = await makeUser();
    const events4 = [await makeEvent(), await makeEvent(), await makeEvent(), await makeEvent()];
    await seedReport({ eventId: events4[0]!, reporterId: reporter });
    await seedReport({ eventId: events4[1]!, reporterId: reporter, status: 'RESOLVED' });
    await seedReport({ eventId: events4[2]!, reporterId: reporter, status: 'DISMISSED' });
    await seedReport({ eventId: events4[3]!, reporterId: reporter, status: 'DISMISSED' });
    await seedReport({ eventId: events4[0]!, reporterId: other });

    expect((await getAdminUser(reporter)).reports).toEqual({ open: 1, resolved: 1, dismissed: 2 });
    expect((await getAdminUser(await makeUser())).reports).toEqual({
      open: 0,
      resolved: 0,
      dismissed: 0,
    });
  });
});
