import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleepFor } from 'node:timers/promises';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Client, type ClientConfig } from 'pg';
import type { Logger } from 'pino';
import { pgErrorCode, pgErrorConstraint } from '../utils/pg-error';
import { seedGenres } from './seed/seed-genres';

/**
 * Applies pending drizzle migrations and the genre seed before the API listens (server.ts, only
 * when deployed). Imports neither config nor the logger, so the real-Postgres tests can call it
 * with their own connection.
 *
 * Everything runs on ONE pg.Client: the session advisory lock, the migration transaction and the
 * seed. drizzle's migrator takes no lock of its own, and two of them at once either apply a data
 * migration twice or die on CREATE SCHEMA; the lock serializes them. A Pool would put the lock and
 * the transaction on different connections.
 */

/** Advisory lock key (bigint form) held while migrating. Listed with the other keys in the README. */
export const MIGRATION_LOCK_KEY = 7_331_003;

/** src/db/migrations under tsx; dist/db/migrations in the image (the Dockerfile copies the SQL). */
export const MIGRATIONS_FOLDER = path.join(__dirname, 'migrations');

export const MIGRATE_DEFAULTS = {
  /** How long to wait for another migrator to finish. */
  lockWaitMs: 120_000,
  /** lock_timeout for each statement once this process holds the lock. */
  ddlLockTimeoutMs: 5_000,
  /** statement_timeout for each statement; the migration rules cap a statement well below it. */
  statementTimeoutMs: 60_000,
  /** idle_in_transaction_session_timeout and idle_session_timeout: frees the lock of a dead host. */
  idleTimeoutMs: 60_000,
  /** pg connectionTimeoutMillis; includes the TLS handshake. */
  connectTimeoutMs: 10_000,
  /** Ceiling of the connect backoff (it starts at 1 s and doubles). */
  retryCapMs: 30_000,
};

/** Connect attempts after which a failure is logged at error level, so an alarm can key on it. */
const ESCALATE_AFTER_ATTEMPTS = 10;

type MigrateLogger = Pick<Logger, 'info' | 'warn' | 'error'>;

// What a retry covers: the database not being there yet (a reboot, a failover, a network blip).
// Everything else, wrong password, no pg_hba entry (RDS refusing plaintext), a missing database,
// and every TLS failure (a bad bundle or hostname, a server without TLS), is permanent: retrying
// cannot fix it, and a loop would hide it behind a "database unreachable" log.
const RETRYABLE_NODE_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
]);
// 57P01 admin shutdown, 57P02 crash shutdown, 57P03 cannot connect now (starting up), 53300 too
// many connections (another client may free a slot; the other 53xxx are resource exhaustion that
// a wait does not fix).
const RETRYABLE_SQLSTATES = new Set(['57P01', '57P02', '57P03', '53300']);
// pg sets no code on these two, so they are recognised by message (pg 8.23, pinned by the
// lockfile; a unit test names both).
const RETRYABLE_MESSAGES = new Set(['timeout expired', 'Connection terminated unexpectedly']);
const MAX_CAUSE_DEPTH = 5;

/** The first `code` string on the error or its cause chain (Node, TLS or SQLSTATE). */
function firstCode(err: unknown): string | undefined {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) return undefined;
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === 'string') return code;
    current = cause;
  }
  return undefined;
}

function firstMessage(err: unknown): string | undefined {
  return err instanceof Error ? err.message : undefined;
}

/** True when a failed connect may succeed later. An allowlist: an unknown error is permanent. */
export function isRetryableConnectError(err: unknown): boolean {
  const code = firstCode(err);
  if (code !== undefined) {
    if (RETRYABLE_NODE_CODES.has(code)) return true;
    const sqlstate = pgErrorCode(err);
    return (
      sqlstate !== undefined && (sqlstate.startsWith('08') || RETRYABLE_SQLSTATES.has(sqlstate))
    );
  }
  const message = firstMessage(err);
  return message !== undefined && RETRYABLE_MESSAGES.has(message);
}

type ConnectOptions = {
  connection: ClientConfig;
  log: MigrateLogger;
  /** Replaced in unit tests. */
  createClient?: (config: ClientConfig) => Client;
  sleep?: (ms: number) => Promise<void>;
} & Pick<typeof MIGRATE_DEFAULTS, 'connectTimeoutMs' | 'retryCapMs'>;

/**
 * Connects, retrying a database that is not reachable yet with 1 s, 2 s, ... backoff capped at
 * retryCapMs and no overall limit (the API used to boot without the database and heal when it came
 * back; a deploy's verify step catches a database that never does). Each attempt uses a new Client,
 * because pg refuses to connect one twice. A permanent error is thrown at once.
 */
export async function connectWithRetry(opts: ConnectOptions): Promise<Client> {
  const create = opts.createClient ?? ((config: ClientConfig) => new Client(config));
  const sleep = opts.sleep ?? ((ms: number) => sleepFor(ms));
  let delayMs = 1_000;

  for (let attempt = 1; ; attempt += 1) {
    const client = create({ ...opts.connection, connectionTimeoutMillis: opts.connectTimeoutMs });
    // A termination while the session sits between statements would otherwise be an unhandled
    // 'error' event that exits the process before the failure is logged. The next query on the
    // client rejects instead.
    client.on('error', (err) => {
      opts.log.warn(
        { event: 'migrations', outcome: 'client_error', code: firstCode(err) },
        'Migration connection error',
      );
    });
    try {
      await client.connect();
      return client;
    } catch (err) {
      client.end().catch(() => undefined);
      if (!isRetryableConnectError(err)) throw err;
      const retryInMs = Math.min(delayMs, opts.retryCapMs);
      const fields = {
        event: 'migrations',
        outcome: 'db_unreachable',
        attempt,
        retryInMs,
        code: firstCode(err),
      };
      if (attempt >= ESCALATE_AFTER_ATTEMPTS) {
        opts.log.error(fields, 'Database unreachable, still retrying');
      } else {
        opts.log.warn(fields, 'Database unreachable, retrying');
      }
      await sleep(retryInMs);
      delayMs = Math.min(delayMs * 2, opts.retryCapMs);
    }
  }
}

export type MigrationOptions = {
  connection: ClientConfig;
  log: MigrateLogger;
  migrationsFolder?: string;
  /** Run the genre seed after the migrations. Default true. */
  seed?: boolean;
  createClient?: (config: ClientConfig) => Client;
  sleep?: (ms: number) => Promise<void>;
} & Partial<typeof MIGRATE_DEFAULTS>;

const MAX_FIELD_CHARS = 1_000;
// Identifier-valued fields of a pg DatabaseError. None can carry a row value.
const PG_LOCATION_FIELDS = ['schema', 'table', 'column', 'dataType', 'routine'] as const;

/**
 * What the `failed` line says about an error, from an allowlist. Never the error itself: pg's
 * message (and so the stack pino builds from it) quotes the offending value for 22P02, 22007,
 * 22008 and 22003 ('invalid input syntax for type integer: "<value>"'), `detail` carries the
 * failing row, and drizzle's message echoes the params. The query is drizzle's statement text,
 * which is repo SQL, never its params.
 */
export function describeMigrationError(err: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const text = (value: unknown, max: number): string | undefined =>
    typeof value === 'string' && value !== '' ? value.slice(0, max) : undefined;

  const type = err instanceof Error ? text(err.constructor.name, 64) : undefined;
  if (type) out.type = type;
  const pgCode = pgErrorCode(err);
  if (pgCode) out.pgCode = pgCode;
  const pgConstraint = pgErrorConstraint(err);
  if (pgConstraint) out.pgConstraint = text(pgConstraint, 128)!;

  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null) break;
    const node = current as Record<string, unknown>;
    const query = text(node.query, MAX_FIELD_CHARS);
    if (query && out.query === undefined) out.query = query;
    if (typeof node.code === 'string' && node.code === pgCode) {
      for (const field of PG_LOCATION_FIELDS) {
        const value = text(node[field], 128);
        if (value) out[field] = value;
      }
    }
    current = node.cause;
  }
  return out;
}

/**
 * How far a run got, logged as `phase` (and `committed`) on a failure. The two need opposite
 * responses: before_commit means the batch rolled back and the database is as it was, so the
 * migration can be fixed in place; committed and seed mean the batch is applied, and drizzle skips
 * an edit to an applied migration, so the fix has to be a new migration or a seed fix.
 */
export type MigrationPhase = 'before_commit' | 'committed' | 'seed';

export type MigrationResult = { applied: number; total: number; genresInserted: number };

async function setSession(client: Client, name: string, ms: number): Promise<void> {
  // SET takes no bind parameters; set_config does.
  await client.query('SELECT set_config($1, $2, false)', [name, String(ms)]);
}

async function appliedCount(client: Client): Promise<number> {
  const exists = await client.query(
    "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present",
  );
  if (!exists.rows[0]?.present) return 0;
  const rows = await client.query('SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations');
  return rows.rows[0].n as number;
}

async function newestCreatedAt(client: Client): Promise<number> {
  const rows = await client.query(
    'SELECT max(created_at) AS newest FROM drizzle.__drizzle_migrations',
  );
  return Number(rows.rows[0]?.newest ?? 0);
}

function readJournal(folder: string): { when: number }[] {
  const raw = readFileSync(path.join(folder, 'meta', '_journal.json'), 'utf8');
  const entries = (JSON.parse(raw) as { entries?: { when: number }[] }).entries;
  if (!Array.isArray(entries)) throw new Error('migrations journal has no entries array');
  return entries;
}

/**
 * Connects (retrying while the database is unreachable), takes the migration lock, applies every
 * pending migration in one transaction, then the genre seed, and disconnects. Any failure after
 * connecting is logged once with its code and phase and rethrown; closing the client releases the lock.
 */
export async function runMigrations(opts: MigrationOptions): Promise<MigrationResult> {
  const cfg = { ...MIGRATE_DEFAULTS, ...opts };
  const folder = cfg.migrationsFolder ?? MIGRATIONS_FOLDER;
  const started = Date.now();
  let client: Client | undefined;
  let phase: MigrationPhase = 'before_commit';

  try {
    const journal = readJournal(folder);
    client = await connectWithRetry({
      connection: cfg.connection,
      log: cfg.log,
      connectTimeoutMs: cfg.connectTimeoutMs,
      retryCapMs: cfg.retryCapMs,
      createClient: cfg.createClient,
      sleep: cfg.sleep,
    });

    await client.query("SET application_name = 'the-drop-migrate'");
    // If this host dies mid-run, the server ends the orphaned session and frees the lock.
    await setSession(client, 'idle_in_transaction_session_timeout', cfg.idleTimeoutMs);
    await setSession(client, 'idle_session_timeout', cfg.idleTimeoutMs);

    // Waiting for another migrator: lock_timeout ends the wait (55P03), and statement_timeout sits
    // just above it so it can't end the wait first.
    await setSession(client, 'lock_timeout', cfg.lockWaitMs);
    await setSession(client, 'statement_timeout', cfg.lockWaitMs + 10_000);
    const tried = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS got', [
      MIGRATION_LOCK_KEY,
    ]);
    if (!tried.rows[0]?.got) {
      cfg.log.info(
        { event: 'migrations', outcome: 'waiting_for_lock' },
        'Waiting for the migration lock',
      );
      await client.query('SELECT pg_advisory_lock($1::bigint)', [MIGRATION_LOCK_KEY]);
    }

    // Holding the lock: bound every statement of the batch.
    await setSession(client, 'lock_timeout', cfg.ddlLockTimeoutMs);
    await setSession(client, 'statement_timeout', cfg.statementTimeoutMs);

    const before = await appliedCount(client);
    await migrate(drizzle(client), { migrationsFolder: folder });
    // migrate() returns after its COMMIT: from here a failure leaves the batch applied.
    phase = 'committed';
    const after = await appliedCount(client);

    // A newest row beyond the journal's last entry means this code is older than the schema (a
    // rollback). Not an error: drizzle skips what it doesn't know.
    const lastWhen = journal.length > 0 ? journal[journal.length - 1]!.when : 0;
    const schemaAhead = (await newestCreatedAt(client)) > lastWhen;

    phase = 'seed';
    const genresInserted = cfg.seed === false ? 0 : await seedGenres(drizzle(client));

    const result = { applied: after - before, total: journal.length, genresInserted };
    cfg.log.info(
      { event: 'migrations', outcome: 'done', ...result, schemaAhead, ms: Date.now() - started },
      'Migrations applied',
    );
    return result;
  } catch (err) {
    cfg.log.error(
      {
        event: 'migrations',
        outcome: 'failed',
        code: pgErrorCode(err) ?? firstCode(err),
        phase,
        committed: phase !== 'before_commit',
        ms: Date.now() - started,
        error: describeMigrationError(err),
      },
      'Migrations failed',
    );
    throw err;
  } finally {
    // Ending the session releases the advisory lock; a broken connection can make end() throw.
    await client?.end().catch(() => undefined);
  }
}
