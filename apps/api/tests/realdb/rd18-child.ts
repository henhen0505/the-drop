import { sql } from 'drizzle-orm';
import { Client } from 'pg';
import { db, pool } from '../../src/db/client';
import { logger } from '../../src/utils/logger';
import { pgErrorCode } from '../../src/utils/pg-error';

// Run by db-timeouts.test.ts (RD-18) in its own Node process, because the failure it guards against
// is the process exiting on an unhandled 'error' event, which would take a vitest worker down with
// it. Takes one scenario name, runs it against the app's real pool (db/client.ts), and prints one
// `RD18_RESULT {json}` line. A crash shows as a non-zero exit with no result line.

type Scenario = 'idle' | 'idle-in-transaction' | 'terminated-mid-transaction';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const loggedEvents: string[] = [];

// Only the structured event name is kept, so nothing from an error can reach the output.
(logger as unknown as { warn: (fields: unknown) => void }).warn = (fields) => {
  const event = (fields as { event?: unknown } | null)?.event;
  if (typeof event === 'string') loggedEvents.push(event);
};

async function waitForClientErrorLog(): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!loggedEvents.includes('db_client_error')) {
    if (Date.now() > deadline) throw new Error('no db_client_error was logged within 5 s');
    await sleep(25);
  }
}

async function backendPid(): Promise<number> {
  const { rows } = await db.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
  return rows[0]!.pid;
}

async function terminate(pid: number, onlyWhileSleeping: boolean): Promise<void> {
  const killer = new Client({ connectionString: process.env.DATABASE_URL });
  await killer.connect();
  try {
    if (onlyWhileSleeping) {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const { rows } = await killer.query(
          `select 1 from pg_stat_activity where pid = $1 and state = 'active' and query like '%pg_sleep%'`,
          [pid],
        );
        if (rows.length > 0) break;
        if (Date.now() > deadline) throw new Error('the statement never started');
        await sleep(25);
      }
    }
    await killer.query('select pg_terminate_backend($1)', [pid]);
  } finally {
    await killer.end();
  }
}

async function run(scenario: Scenario): Promise<Record<string, unknown>> {
  let transactionCode: string | undefined;
  let transactionRejected = false;

  if (scenario === 'idle') {
    // The query leaves its connection idle in the pool; the server then drops it.
    await terminate(await backendPid(), false);
  } else if (scenario === 'idle-in-transaction') {
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL idle_in_transaction_session_timeout = '300ms'`);
        await sleep(800);
        await tx.execute(sql`select 1`);
      });
    } catch (err) {
      transactionRejected = true;
      transactionCode = pgErrorCode(err);
    }
  } else {
    try {
      await db.transaction(async (tx) => {
        const { rows } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        const killed = terminate(rows[0]!.pid, true);
        try {
          await tx.execute(sql`select pg_sleep(20)`);
        } finally {
          await killed;
        }
      });
    } catch (err) {
      transactionRejected = true;
      transactionCode = pgErrorCode(err);
    }
  }

  await waitForClientErrorLog();
  const { rows } = await db.execute<{ ok: number }>(sql`select 1 as ok`);
  return {
    scenario,
    poolRecovered: rows[0]?.ok === 1,
    clientErrorLogged: loggedEvents.includes('db_client_error'),
    transactionRejected,
    transactionCode,
  };
}

async function main(): Promise<void> {
  const scenario = process.argv[2] as Scenario;
  if (!['idle', 'idle-in-transaction', 'terminated-mid-transaction'].includes(scenario)) {
    throw new Error('unknown scenario');
  }
  const result = await run(scenario);
  console.log(`RD18_RESULT ${JSON.stringify(result)}`);
  await pool.end();
  process.exit(0);
}

main().catch(() => {
  console.log('RD18_RESULT {"failed":true}');
  process.exit(2);
});
