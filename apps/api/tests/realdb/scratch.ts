import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from 'pg';

/**
 * Scratch databases and journal folders for tests that run the migrator itself. The lane's own
 * database already has the migrations applied; these start empty, on the same server (the role
 * needs CREATEDB). The name keeps "test" in it, which the lane's guard requires.
 */

const MIGRATIONS = path.resolve(__dirname, '../../src/db/migrations');

export interface ScratchDb {
  name: string;
  url: string;
  /** A short-lived client on the scratch database, for the test's own queries and lock holders. */
  connect(): Promise<Client>;
  drop(): Promise<void>;
}

function laneUrl(): URL {
  const raw = process.env.REALDB_DATABASE_URL;
  if (!raw) throw new Error('REALDB_DATABASE_URL is not set');
  return new URL(raw);
}

export async function createScratchDb(): Promise<ScratchDb> {
  const name = `migrate_scratch_test_${randomBytes(6).toString('hex')}`;
  const admin = new Client({ connectionString: laneUrl().toString() });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  const url = new URL(laneUrl());
  url.pathname = `/${name}`;
  const clients: Client[] = [];
  return {
    name,
    url: url.toString(),
    async connect() {
      const client = new Client({ connectionString: url.toString() });
      client.on('error', () => undefined);
      await client.connect();
      clients.push(client);
      return client;
    },
    async drop() {
      await Promise.all(clients.map((c) => c.end().catch(() => undefined)));
      const cleanup = new Client({ connectionString: laneUrl().toString() });
      await cleanup.connect();
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

interface Journal {
  version: string;
  dialect: string;
  entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
}

/**
 * A copy of the real migrations folder holding the first `count` journal entries (all by default)
 * followed by `extra` entries whose SQL is given. Returns the folder; remove it with removeFolder.
 */
export function journalFolder(
  opts: { count?: number; extra?: { tag: string; sql: string }[] } = {},
): string {
  const journal = JSON.parse(
    fs.readFileSync(path.join(MIGRATIONS, 'meta', '_journal.json'), 'utf8'),
  ) as Journal;
  const kept = journal.entries.slice(0, opts.count ?? journal.entries.length);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-journal-'));
  fs.mkdirSync(path.join(dir, 'meta'));
  for (const entry of kept) {
    fs.copyFileSync(path.join(MIGRATIONS, `${entry.tag}.sql`), path.join(dir, `${entry.tag}.sql`));
  }
  const entries = [...kept];
  let when = journal.entries[journal.entries.length - 1]!.when;
  for (const extra of opts.extra ?? []) {
    when += 60_000;
    entries.push({
      idx: entries.length,
      version: journal.entries[0]!.version,
      when,
      tag: extra.tag,
      breakpoints: true,
    });
    fs.writeFileSync(path.join(dir, `${extra.tag}.sql`), extra.sql);
  }
  fs.writeFileSync(
    path.join(dir, 'meta', '_journal.json'),
    JSON.stringify({ ...journal, entries }, null, 2),
  );
  return dir;
}

export function removeFolder(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}
