import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import supertest from 'supertest';
import { createApp } from '../../src/app';
import { db, pool } from '../../src/db/client';
import { passwordResetTokens } from '../../src/db/schema/auth';
import { users } from '../../src/db/schema/users';
import { settleDetached } from '../../src/utils/detached';
import { pgErrorCode, pgErrorConstraint } from '../../src/utils/pg-error';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). P-G2: every stored email is trimmed
// and lower-case, every entry point normalizes before it matches, and migration 0017 (a data UPDATE,
// then users_email_normalized) gets existing rows there or fails loudly. Each case names the mutant it
// was watched failing against in a scratch worktree.

const MIGRATIONS = path.resolve(__dirname, '../../src/db/migrations');
const CONSTRAINT = 'users_email_normalized';
const PASSWORD = 'correct-horse-1';

const createdUserIds: string[] = [];

afterEach(async () => {
  if (createdUserIds.length > 0) {
    await db.delete(users).where(inArray(users.id, createdUserIds.splice(0)));
  }
});

afterAll(async () => {
  // loginUser and rotateRefreshToken write throttle and grant rows, which have no foreign key to
  // users, so deleting the test users doesn't remove them. Realdb files run one at a time.
  await db.execute(sql`DELETE FROM login_throttle`);
  await db.execute(sql`DELETE FROM device_trust_grants`);
  await pool.end();
});

const storedEmail = async (id: string) =>
  (await db.select({ email: users.email }).from(users).where(eq(users.id, id)))[0]?.email;

describe('email normalization through the API (P-G2)', () => {
  // Each test builds its own app: the signup and recovery limiters keep their counts per app.

  it('registers "Ada@Example.com " as ada@example.com and refuses the same address in another casing', async () => {
    // Kills: emailSchema without trim().toLowerCase().
    const app = createApp();
    const local = `Ada-${randomUUID()}`;

    const res = await supertest(app)
      .post('/api/v1/auth/register')
      .send({ email: ` ${local}@Example.com `, password: PASSWORD, displayName: 'Ada' });

    expect(res.status).toBe(201);
    createdUserIds.push(res.body.data.user.id);
    expect(res.body.data.user.email).toBe(`${local.toLowerCase()}@example.com`);
    expect(await storedEmail(res.body.data.user.id)).toBe(`${local.toLowerCase()}@example.com`);

    const again = await supertest(app)
      .post('/api/v1/auth/register')
      .send({
        email: `${local.toUpperCase()}@EXAMPLE.COM`,
        password: PASSWORD,
        displayName: 'Ada',
      });
    expect(again.status).toBe(409);
  });

  it('logs in and starts a password reset with the email in any casing and with surrounding spaces', async () => {
    // Kills: emailSchema without trim().toLowerCase() (login 401, forgot-password finds no user).
    const app = createApp();
    const email = `ada-${randomUUID()}@example.com`;
    const registered = await supertest(app)
      .post('/api/v1/auth/register')
      .send({ email, password: PASSWORD, displayName: 'Ada' });
    expect(registered.status).toBe(201);
    const userId: string = registered.body.data.user.id;
    createdUserIds.push(userId);

    for (const typed of [email.toUpperCase(), `  ${email}`, ` ${email.toUpperCase()}\t`]) {
      const login = await supertest(app)
        .post('/api/v1/auth/login')
        .send({ email: typed, password: PASSWORD });
      expect(login.status, `login as ${JSON.stringify(typed)}`).toBe(200);
      expect(login.body.data.user.id).toBe(userId);

      const before = await resetRowCount(userId);
      const forgot = await supertest(app)
        .post('/api/v1/auth/forgot-password')
        .send({ email: typed });
      expect(forgot.status).toBe(200);
      await settleDetached(); // the insert runs after the response
      expect(await resetRowCount(userId), `reset for ${JSON.stringify(typed)}`).toBe(before + 1);
    }
  });
});

async function resetRowCount(userId: string): Promise<number> {
  return (
    await db
      .select({ id: passwordResetTokens.id })
      .from(passwordResetTokens)
      .where(eq(passwordResetTokens.userId, userId))
  ).length;
}

describe('users_email_normalized (P-G2)', () => {
  const insertRaw = (email: string) =>
    pool.query("INSERT INTO users (email, display_name) VALUES ($1, 'check') RETURNING id", [
      email,
    ]);

  it.each([
    ['mixed case', 'Ada@example.com'],
    ['upper case', 'ADA@EXAMPLE.COM'],
    ['a leading space', ' ada@example.com'],
    ['a trailing space', 'ada@example.com '],
    ['a trailing tab', 'ada@example.com\t'],
    ['a leading newline', '\nada@example.com'],
    ['a leading no-break space', '\u00A0ada@example.com'],
    ['an inner space', 'ada lovelace@example.com'],
    ['a Kelvin sign', '\u212Aate@example.com'],
  ])('rejects an insert with %s with a 23514 on the constraint', async (_name, email) => {
    // Kills: no CHECK in 0017, a CHECK that only compares with lower(), or one that trims but allows
    // inner whitespace and non-ASCII.
    const err = await insertRaw(email).catch((e: unknown) => e);
    expect(pgErrorCode(err)).toBe('23514');
    expect(pgErrorConstraint(err)).toBe(CONSTRAINT);
  });

  it('rejects an update that makes a stored email mixed-case, and accepts a normalized one', async () => {
    // Kills: no CHECK, or one that doesn't compare with lower().
    const { rows } = await insertRaw(`${randomUUID()}@example.com`);
    createdUserIds.push(rows[0].id);

    const err = await pool
      .query("UPDATE users SET email = 'Mixed@example.com' WHERE id = $1", [rows[0].id])
      .catch((e: unknown) => e);
    expect(pgErrorCode(err)).toBe('23514');

    await pool.query('UPDATE users SET email = $2 WHERE id = $1', [
      rows[0].id,
      `${randomUUID()}@example.org`,
    ]);
  });
});

interface JournalEntry {
  idx: number;
  when: number;
  tag: string;
}
const journal = JSON.parse(
  fs.readFileSync(path.join(MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
) as { entries: JournalEntry[] } & Record<string, unknown>;
function journalEntry(tag: string): JournalEntry {
  const entry = journal.entries.find((e) => e.tag === tag);
  if (!entry) throw new Error(`${tag} is not in the journal`);
  return entry;
}
const ENTRY_0016 = journalEntry('0016_logout_session_family');
const ENTRY_0017 = journalEntry('0017_users_email_normalized');
const migrationSql = (tag: string) =>
  fs.readFileSync(path.join(MIGRATIONS, `${tag}.sql`)).toString();
/** drizzle's migrator records sha256 of the whole .sql file. */
const hashOf = (tag: string) => createHash('sha256').update(migrationSql(tag)).digest('hex');

/** A migrations folder holding the journal up to and including `last`, so later files can't join in. */
async function withFolderUpTo(last: JournalEntry, fn: (folder: string) => Promise<void>) {
  const subset = { ...journal, entries: journal.entries.filter((e) => e.idx <= last.idx) };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), `realdb-upto-${last.idx}-`));
  try {
    fs.mkdirSync(path.join(folder, 'meta'));
    fs.writeFileSync(path.join(folder, 'meta', '_journal.json'), JSON.stringify(subset));
    for (const e of subset.entries) {
      fs.copyFileSync(path.join(MIGRATIONS, `${e.tag}.sql`), path.join(folder, `${e.tag}.sql`));
    }
    await fn(folder);
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
}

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

const migrateUpTo = (scratch: Pool, last: JournalEntry) =>
  withFolderUpTo(last, (folder) => migrate(drizzle(scratch), { migrationsFolder: folder }));

const migrationRows = async (target: Pool) =>
  (
    await target.query<{ n: number; xacts: number }>(
      'SELECT count(*)::int AS n, count(DISTINCT xmin::text)::int AS xacts FROM drizzle.__drizzle_migrations',
    )
  ).rows[0];

const recordedHash = async (target: Pool, entry: JournalEntry) =>
  (
    await target.query<{ hash: string }>(
      'SELECT hash FROM drizzle.__drizzle_migrations WHERE created_at = $1',
      [entry.when],
    )
  ).rows.map((r) => r.hash);

const constraintDef = async (target: Pool) =>
  (
    await target.query<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'public.users'::regclass AND conname = $1`,
      [CONSTRAINT],
    )
  ).rows.map((r) => r.def);
const CONSTRAINT_DEF = [
  `CHECK (((email = lower((email COLLATE "C"))) AND ((email COLLATE "C") ~ '^[!-~]+$'::text)))`,
];

const emailsOf = async (target: Pool) =>
  (await target.query<{ email: string }>('SELECT email FROM users ORDER BY display_name')).rows.map(
    (r) => r.email,
  );

// display_name orders the rows.
const LEGACY_ROWS: [string, string][] = [
  ['1', 'Ada@Example.com'],
  ['2', '  bob@example.com'],
  ['3', 'CAROL@EXAMPLE.COM  '],
  ['4', 'already@example.com'],
  ['5', 'Dave@Example.com\t'],
];
const NORMALIZED = [
  'ada@example.com',
  'bob@example.com',
  'carol@example.com',
  'already@example.com',
  'dave@example.com',
];

async function seedLegacyRows(scratch: Pool) {
  for (const [name, email] of LEGACY_ROWS) {
    await scratch.query('INSERT INTO users (email, display_name) VALUES ($1, $2)', [email, name]);
  }
}

describe('migration 0017 (P-G2)', () => {
  it('applies in one batch with every earlier migration on an empty database, and the lane runs this file', async () => {
    // Kills: an edited constraint expression (e.g. no COLLATE "C"), which changes the def and the hash.
    await withScratchDatabase('m17batch', async (scratch) => {
      await migrate(drizzle(scratch), { migrationsFolder: MIGRATIONS });
      expect(await migrationRows(scratch)).toEqual({ n: journal.entries.length, xacts: 1 });
      expect(await recordedHash(scratch, ENTRY_0017)).toEqual([hashOf(ENTRY_0017.tag)]);
      expect(await constraintDef(scratch)).toEqual(CONSTRAINT_DEF);
    });

    // The lane's own database was migrated from this exact 0017 file.
    expect(await recordedHash(pool, ENTRY_0017)).toEqual([hashOf(ENTRY_0017.tag)]);
    expect(await constraintDef(pool)).toEqual(CONSTRAINT_DEF);
  });

  it('lowercases and trims mixed-case rows on a populated 0016 database, and touches only those', async () => {
    // Kills: no UPDATE (the constraint fails the batch), an UPDATE that trims spaces only (the tab-padded row
    // fails the constraint), an UPDATE without the WHERE (the untouched row's xmin changes).
    await withScratchDatabase('m17alone', async (scratch) => {
      await migrateUpTo(scratch, ENTRY_0016);
      await seedLegacyRows(scratch);
      const ids = async () =>
        (await scratch.query('SELECT id, xmin::text FROM users ORDER BY display_name')).rows;
      const before = await ids();

      await migrateUpTo(scratch, ENTRY_0017);

      expect(await emailsOf(scratch)).toEqual(NORMALIZED);
      const after = await ids();
      expect(after.map((r) => r.id)).toEqual(before.map((r) => r.id));
      expect(after[3]!.xmin).toBe(before[3]!.xmin);
      expect(after[0]!.xmin).not.toBe(before[0]!.xmin);
      expect(await migrationRows(scratch)).toEqual({ n: ENTRY_0017.idx + 1, xacts: 2 });
      expect(await constraintDef(scratch)).toEqual(CONSTRAINT_DEF);
    });
  });

  it('fails with a unique violation on a case-duplicate pair and leaves the database as it was', async () => {
    // Kills: a migration that deletes or merges duplicates instead of failing, and one that skips the
    // UPDATE (the CHECK would fail with a 23514, not the 23505 asserted here).
    await withScratchDatabase('m17dup', async (scratch) => {
      await migrateUpTo(scratch, ENTRY_0016);
      await seedLegacyRows(scratch);
      await scratch.query(
        "INSERT INTO users (email, display_name) VALUES ('ADA@example.com ', '6')",
      );
      const before = await emailsOf(scratch);

      const err = await migrateUpTo(scratch, ENTRY_0017).catch((e: unknown) => e);

      expect(pgErrorCode(err)).toBe('23505');
      expect(pgErrorConstraint(err)).toBe('users_email_unique');
      // Nothing from the batch survived: no rewritten row, no constraint, no 0017 row recorded.
      expect(await emailsOf(scratch)).toEqual(before);
      expect(await constraintDef(scratch)).toEqual([]);
      expect(await migrationRows(scratch)).toEqual({ n: ENTRY_0016.idx + 1, xacts: 1 });
    });
  });

  it('fails on a legacy non-ASCII row with a check violation and leaves the database as it was', async () => {
    // Kills: an UPDATE or CHECK that lets a non-ASCII address through.
    await withScratchDatabase('m17ascii', async (scratch) => {
      await migrateUpTo(scratch, ENTRY_0016);
      await seedLegacyRows(scratch);
      await scratch.query(
        "INSERT INTO users (email, display_name) VALUES ('JÜRGEN@Example.com', '6')",
      );
      const before = await emailsOf(scratch);

      const err = await migrateUpTo(scratch, ENTRY_0017).catch((e: unknown) => e);

      expect(pgErrorCode(err)).toBe('23514');
      expect(pgErrorConstraint(err)).toBe(CONSTRAINT);
      expect(await emailsOf(scratch)).toEqual(before);
      expect(await migrationRows(scratch)).toEqual({ n: ENTRY_0016.idx + 1, xacts: 1 });
    });
  });

  it('rolls back with the statement its header gives, and applies again afterwards', async () => {
    // Kills: a header rollback that names the wrong constraint (the query errors, or the mixed-case
    // insert below still hits the CHECK).
    const text = migrationSql(ENTRY_0017.tag);
    const header = text.split('\n').find((line) => line.startsWith('-- Rollback:'));
    expect(header, '0017 names no rollback in its header').toBeDefined();
    const down = header!.slice('-- Rollback:'.length).trim();

    await withScratchDatabase('m17down', async (scratch) => {
      await migrateUpTo(scratch, ENTRY_0017);
      expect(await constraintDef(scratch)).toEqual(CONSTRAINT_DEF);

      await scratch.query(down);
      expect(await constraintDef(scratch)).toEqual([]);
      // Old code runs on the rolled-back table.
      await seedLegacyRows(scratch);

      // Up again, statement by statement as drizzle runs them.
      for (const statement of text.split('--> statement-breakpoint')) {
        await scratch.query(statement);
      }
      expect(await emailsOf(scratch)).toEqual(NORMALIZED);
      expect(await constraintDef(scratch)).toEqual(CONSTRAINT_DEF);
    });
  });
});
