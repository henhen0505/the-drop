import fs from 'node:fs';
import path from 'node:path';
import { Pool, type PoolConfig } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { config } from '../config/index';
import { logger } from '../utils/logger';
import { pgErrorCode } from '../utils/pg-error';
import * as schema from './schema/index';

/**
 * Connections in the pool. Auth's session-lock rule (a transaction holding the session lock uses
 * only its own `tx`) is what keeps this small number from being exhausted by lock waiters.
 */
export const POOL_MAX = 10;

/**
 * The AWS RDS global CA bundle, committed in apps/api/certs (see the README there) and copied into
 * the image beside dist. Resolves to the same place from src (tsx) and dist (the image).
 */
const RDS_CA_BUNDLE = path.join(__dirname, '../../certs/rds-global-bundle.pem');

/**
 * Where the API connects and how: the URL, TCP keepalive and, when deployed, verified TLS. The Pool
 * below and the boot-time migrator (db/migrate.ts) are both built from it, so neither can reach RDS
 * in the clear or with a different trust store. Probes keep a connection waiting on a dead or
 * black-holed server from hanging until TCP gives up; idle pool clients are closed by
 * idleTimeoutMillis before the first probe anyway.
 *
 * Deployed, the bundle is read at import, so a missing file fails boot before any query.
 * config/index.ts refuses a DATABASE_URL query string there, because pg lets one (sslmode) replace
 * this `ssl` object.
 *
 * Identity and transport only. The pool's timeouts, size and application_name stay on the Pool
 * call below; the migrator sets its own on its session.
 */
export const pgConnectionConfig = {
  connectionString: config.database.url,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
  ...(config.deployed
    ? { ssl: { ca: fs.readFileSync(RDS_CA_BUNDLE, 'utf8'), rejectUnauthorized: true } }
    : {}),
} satisfies PoolConfig;

/**
 * Shared pg connection pool + Drizzle client. Lazily connects on first
 * query (pg's Pool does not open a connection until used), so importing
 * this module doesn't require a live database at process startup.
 *
 * Timeouts. The three server-side ones are sent as startup parameters, so every connection has
 * them from its first query and no SET runs on connect. A transaction that needs another value
 * uses SET LOCAL, which reverts at its end.
 *  - lock_timeout ends a lock wait with 55P03, which the HTTP layer answers with a 503 and the
 *    dedup drain retries. For a single-wait statement (the session lock) that is the guarantee.
 *    A statement that waits several times can end in 57014 instead, and a deadlock cycle that
 *    closes more than about 4 s after the first waiter began waiting ends that waiter in 55P03
 *    (a 503) rather than 40P01. Both are still rolled back.
 *  - statement_timeout must stay above lock_timeout (the config checks it), or a lock wait would
 *    end in 57014 and not 55P03.
 *  - idle_in_transaction_session_timeout frees the locks of a transaction whose callback awaits
 *    something that never settles. The server then terminates that connection, which is why each
 *    client gets an error listener below.
 *  - connectionTimeoutMillis bounds both the wait for a free client and the opening of a new
 *    connection. Without it a full pool hangs every request behind it.
 * pg's client-side query_timeout is deliberately not used: it fails the promise but leaves the
 * query running, and a drizzle transaction would hand that busy connection back to the pool.
 *
 * Never put these in a shared connection config, a role or database default, or the connection
 * string: pg lets query parameters in the URL override them (the config refuses such a URL), and
 * the migrator and other tools need their own values.
 */
export const pool = new Pool({
  ...pgConnectionConfig,
  max: POOL_MAX,
  idleTimeoutMillis: 10_000,
  connectionTimeoutMillis: config.database.poolAcquireTimeoutMs,
  lock_timeout: config.database.lockTimeoutMs,
  statement_timeout: config.database.statementTimeoutMs,
  idle_in_transaction_session_timeout: config.database.idleInTransactionTimeoutMs,
  application_name: 'the-drop-api',
});

// A server-side termination (restart, failover, idle_in_transaction_session_timeout) makes the
// client emit 'error'. pg-pool removes its own listener from a client that is checked out, so with
// no listener of ours that event is unhandled and Node exits.
pool.on('connect', (client) => {
  client.on('error', (err) => {
    logger.warn(
      { event: 'db_client_error', pgCode: pgErrorCode(err), err },
      'Database client error',
    );
  });
});
// pg-pool re-emits an idle client's error on the pool, and an unhandled 'error' event exits the
// process. The client listener above has already logged it and the pool drops the client.
pool.on('error', () => undefined);

export const db = drizzle(pool, { schema });

export type Database = typeof db;

/** Pool occupancy, for logs that explain a pool timeout. */
export function poolStats(): { total: number; idle: number; waiting: number } {
  return { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount };
}
