import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = join(__dirname, '../../../src/db/migrations');
const journal = JSON.parse(readFileSync(join(DIR, 'meta/_journal.json'), 'utf8')) as {
  entries: { idx: number; when: number; tag: string }[];
};
const sqlTags = readdirSync(DIR)
  .filter((f) => f.endsWith('.sql'))
  .map((f) => f.slice(0, -'.sql'.length));

// drizzle applies only entries whose `when` is greater than the last applied created_at, so an entry
// whose `when` doesn't increase is silently skipped on a database that already ran a later one.
describe('migration journal', () => {
  it('numbers idx contiguously from 0', () => {
    expect(journal.entries.map((e) => e.idx)).toEqual(journal.entries.map((_, i) => i));
  });

  it('has a strictly increasing when', () => {
    journal.entries.slice(1).forEach((entry, i) => {
      expect(entry.when, `${entry.tag} vs ${journal.entries[i]!.tag}`).toBeGreaterThan(
        journal.entries[i]!.when,
      );
    });
  });

  it('has a .sql file for every tag and a journal entry for every .sql file', () => {
    expect([...journal.entries.map((e) => e.tag)].sort()).toEqual([...sqlTags].sort());
  });
});
