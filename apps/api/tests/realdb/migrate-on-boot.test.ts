import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Writable } from 'node:stream';
import type { Client } from 'pg';
import pino from 'pino';
import { MIGRATION_LOCK_KEY, runMigrations } from '../../src/db/migrate';
import { GENRE_TREE } from '../../src/db/seed/genre-data';
import { pgErrorCode } from '../../src/utils/pg-error';
import { createScratchDb, journalFolder, removeFolder, type ScratchDb } from './scratch';

// The boot-time migrator (db/migrate.ts) against real Postgres, each case on its own empty scratch
// database. Every case names the mutant it was watched failing against.

const BAD_SQL = 'SELECT * FROM table_that_does_not_exist';

let scratch: ScratchDb;
const folders: string[] = [];
const holders: Client[] = [];

const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });
const folder = (opts?: Parameters<typeof journalFolder>[0]) => {
  const dir = journalFolder(opts);
  folders.push(dir);
  return dir;
};
const run = (extra: Partial<Parameters<typeof runMigrations>[0]> = {}) =>
  runMigrations({
    connection: { connectionString: scratch.url },
    log: log(),
    migrationsFolder: folder(),
    ...extra,
  });

async function scalar<T>(sql: string, params: unknown[] = []): Promise<T> {
  const client = await scratch.connect();
  const res = await client.query(sql, params);
  return res.rows[0]?.v as T;
}
const journalRows = async () =>
  (await scalar<boolean>("SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS v"))
    ? scalar<number>('SELECT count(*)::int AS v FROM drizzle.__drizzle_migrations')
    : 0;
const tableExists = (name: string) =>
  scalar<boolean>('SELECT to_regclass($1) IS NOT NULL AS v', [`public.${name}`]);
const genreCount = () => scalar<number>('SELECT count(*)::int AS v FROM genres');
const migrationLocks = () =>
  scalar<number>(
    `SELECT count(*)::int AS v FROM pg_locks
     WHERE locktype = 'advisory' AND classid = 0 AND objid = $1 AND objsubid = 1
       AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
    [MIGRATION_LOCK_KEY],
  );

const slugify = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
const EXPECTED_GENRES = new Set(
  GENRE_TREE.flatMap((g) => [g.name, ...(g.children ?? [])]).map(slugify),
).size;

beforeEach(async () => {
  scratch = await createScratchDb();
});

afterEach(async () => {
  await Promise.all(holders.splice(0).map((c) => c.end().catch(() => undefined)));
  await scratch.drop();
  for (const dir of folders.splice(0)) removeFolder(dir);
});

async function holder(): Promise<Client> {
  const client = await scratch.connect();
  holders.push(client);
  return client;
}

describe('runMigrations on an empty database', () => {
  it('R1: applies every journal entry, seeds the genres and leaves no lock behind', async () => {
    // Kills: a wrong migrations path, the seed not wired in, a lock that outlives the run.
    const logger = log();
    const dir = folder();
    const result = await run({ log: logger, migrationsFolder: dir });
    expect(result.total).toBeGreaterThanOrEqual(20);
    expect(result.applied).toBe(result.total);
    expect(await journalRows()).toBe(result.total);
    expect(result.genresInserted).toBe(EXPECTED_GENRES);
    expect(await genreCount()).toBe(EXPECTED_GENRES);
    expect(await migrationLocks()).toBe(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'migrations', outcome: 'done', schemaAhead: false }),
      expect.any(String),
    );
  });

  it('R2: a second run applies nothing and inserts nothing', async () => {
    // Kills: a seed that is not idempotent, re-applied migrations.
    const first = await run();
    const second = await run();
    expect(second).toEqual({ applied: 0, total: first.total, genresInserted: 0 });
    expect(await journalRows()).toBe(first.total);
    expect(await genreCount()).toBe(EXPECTED_GENRES);
  });

  it('R3: two runs at once apply each migration once', async () => {
    // Kills: the lock removed, or taken on a different connection than the transaction (a
    // duplicate apply, or a 23505 on CREATE SCHEMA drizzle).
    const dir = folder();
    const [a, b] = await Promise.all([
      run({ migrationsFolder: dir }),
      run({ migrationsFolder: dir }),
    ]);
    expect(a.applied + b.applied).toBe(a.total);
    expect(Math.min(a.applied, b.applied)).toBe(0);
    expect(await journalRows()).toBe(a.total);
    expect(
      await scalar<number>(
        'SELECT count(DISTINCT created_at)::int AS v FROM drizzle.__drizzle_migrations',
      ),
    ).toBe(a.total);
    expect(await genreCount()).toBe(EXPECTED_GENRES);
    expect(a.genresInserted + b.genresInserted).toBe(EXPECTED_GENRES);
  });
});

describe('runMigrations when something is in the way', () => {
  it('R4: gives up on a lock another session holds, within lockWaitMs, with nothing applied', async () => {
    // Kills: an unbounded wait (boot hangs), no lock at all (it would apply), lock_timeout not set
    // on the lock's own session.
    const other = await holder();
    await other.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
    const logger = log();
    const started = Date.now();
    const err = await run({ lockWaitMs: 500, log: logger }).then(
      () => undefined,
      (e: unknown) => e,
    );
    const elapsed = Date.now() - started;
    expect(pgErrorCode(err)).toBe('55P03');
    expect(elapsed).toBeGreaterThanOrEqual(400);
    expect(elapsed).toBeLessThan(5_000);
    expect(await journalRows()).toBe(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'waiting_for_lock' }),
      expect.any(String),
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failed', code: '55P03' }),
      expect.any(String),
    );
  });

  it('R5: a failing migration rolls the whole batch back, frees the lock and skips the seed', async () => {
    // Kills: one commit per migration (a half apply), a lock left behind after a failure, a seed
    // that runs on a failed batch.
    const base = await run({ seed: false });
    const bad = folder({
      extra: [
        { tag: '9000_good', sql: 'CREATE TABLE migrate_probe_good (id int);' },
        { tag: '9001_bad', sql: BAD_SQL },
      ],
    });
    const logger = log();
    const err = await run({ migrationsFolder: bad, log: logger }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgErrorCode(err)).toBe('42P01');
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'failed', phase: 'before_commit', committed: false }),
      expect.any(String),
    );
    expect(await tableExists('migrate_probe_good')).toBe(false);
    expect(await journalRows()).toBe(base.total);
    expect(await genreCount()).toBe(0);
    expect(await migrationLocks()).toBe(0);
    const other = await holder();
    expect(
      (await other.query('SELECT pg_try_advisory_lock($1::bigint) AS v', [MIGRATION_LOCK_KEY]))
        .rows[0].v,
    ).toBe(true);
  });

  it('R9: a seed failure after the commit leaves the batch applied and the log says committed', async () => {
    // Kills: one undifferentiated failed line (the operator would "fix the migration in place",
    // and drizzle skips an edit to an applied migration), a phase set before the commit.
    const base = await run();
    const other = await holder();
    await other.query('BEGIN');
    await other.query('LOCK TABLE genres IN SHARE MODE'); // blocks the seed's INSERT, not the DDL
    const added = folder({
      extra: [{ tag: '9000_new_table', sql: 'CREATE TABLE migrate_probe_committed (id int);' }],
    });
    const logger = log();
    const err = await run({
      migrationsFolder: added,
      log: logger,
      ddlLockTimeoutMs: 500,
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    await other.query('ROLLBACK');
    expect(pgErrorCode(err)).toBe('55P03');
    // The batch is applied even though the run failed.
    expect(await tableExists('migrate_probe_committed')).toBe(true);
    expect(await journalRows()).toBe(base.total + 1);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'failed',
        code: '55P03',
        phase: 'seed',
        committed: true,
      }),
      expect.any(String),
    );
    expect(await migrationLocks()).toBe(0);
  });

  it('R10: a cast that fails on a user row logs the SQLSTATE and no row value, through the real logger', async () => {
    // Kills: logging the error object. pg's message quotes the value for 22P02 and pino appends
    // it to the stack, so the scrubbed line still carried the email.
    const { loggerOptions } = await import('../../src/utils/logger');
    await run({ seed: false });
    const client = await holder();
    await client.query(
      "INSERT INTO users (email, password_hash, display_name) VALUES ('alice.probe@example.com', '$argon2id$v=19$PROBEHASH', 'Alice Secretname')",
    );
    let output = '';
    const sink = new Writable({
      write(chunk, _encoding, done) {
        output += String(chunk);
        done();
      },
    });
    const real = pino({ ...loggerOptions, level: 'info' }, sink);
    const cast = folder({
      extra: [{ tag: '9000_cast', sql: 'UPDATE users SET display_name = (email::integer)::text;' }],
    });
    const err = await run({ migrationsFolder: cast, log: real }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgErrorCode(err)).toBe('22P02');
    // The premise: the raw error does carry the value, so the line is clean only by construction.
    expect(
      JSON.stringify(err, Object.getOwnPropertyNames(err)) + String((err as Error).cause),
    ).toContain('alice.probe@example.com');
    const lines = output.split('\n').filter((l) => l !== '');
    const failed = lines.find((l) => l.includes('"outcome":"failed"'));
    expect(failed).toBeDefined();
    for (const secret of ['alice.probe@example.com', 'PROBEHASH', 'Secretname']) {
      expect(output).not.toContain(secret);
    }
    expect(JSON.parse(failed!)).toMatchObject({
      outcome: 'failed',
      code: '22P02',
      committed: false,
      error: { pgCode: '22P02' },
    });
  });

  it('R6: a statement past statementTimeoutMs fails and rolls back everything pending', async () => {
    // Kills: the timeouts set on another connection (a switch to a Pool), or never set.
    const base = await run({ seed: false });
    const slow = folder({
      extra: [
        { tag: '9000_good', sql: 'CREATE TABLE migrate_probe_good (id int);' },
        { tag: '9001_slow', sql: 'SELECT pg_sleep(3);' },
      ],
    });
    const started = Date.now();
    const err = await run({ migrationsFolder: slow, statementTimeoutMs: 500 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgErrorCode(err)).toBe('57014');
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(await tableExists('migrate_probe_good')).toBe(false);
    expect(await journalRows()).toBe(base.total);
  });

  it('R7: DDL that would queue behind a table lock fails after ddlLockTimeoutMs', async () => {
    // Kills: no lock_timeout once the migrator holds the lock, so a migration queues behind app
    // traffic (and app traffic behind it).
    const base = await run({ seed: false });
    const other = await holder();
    await other.query('BEGIN');
    await other.query('LOCK TABLE genres IN ACCESS SHARE MODE');
    const alter = folder({
      extra: [{ tag: '9000_alter', sql: 'ALTER TABLE genres ADD COLUMN probe int;' }],
    });
    const started = Date.now();
    const err = await run({ migrationsFolder: alter, ddlLockTimeoutMs: 500 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(pgErrorCode(err)).toBe('55P03');
    expect(Date.now() - started).toBeLessThan(3_000);
    await other.query('ROLLBACK');
    expect(
      await scalar<boolean>(
        "SELECT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'genres' AND column_name = 'probe') AS v",
      ),
    ).toBe(false);
    expect(await journalRows()).toBe(base.total);
  });

  it('R8: older code on a newer schema is a no-op and logs schemaAhead', async () => {
    // Kills: a "database is ahead" refusal, which would block a rollback to the previous image.
    const full = await run();
    const logger = log();
    const older = folder({ count: full.total - 1 });
    const result = await run({ migrationsFolder: older, log: logger });
    expect(result).toEqual({ applied: 0, total: full.total - 1, genresInserted: 0 });
    expect(await journalRows()).toBe(full.total);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'done', applied: 0, schemaAhead: true }),
      expect.any(String),
    );
  });
});
