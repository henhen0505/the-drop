import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = join(__dirname, '../../../src/db/migrations');
// DDL only: UPDATE and INSERT legitimately follow an open paren or WITH clause.
const STATEMENT_START = /^(ALTER|CREATE|DROP)\b/i;
const FIRST_LINE =
  /^(ALTER|CREATE|DROP|INSERT|UPDATE|DELETE|DO|WITH|COMMENT|GRANT|REVOKE|TRUNCATE)\b/i;
const files = readdirSync(DIR).filter((f) => f.endsWith('.sql'));

// drizzle splits a file on '--> statement-breakpoint' and sends each chunk as one statement, so a comment
// line that lost its '--' prefix becomes part of the SQL and breaks the whole one-transaction batch.
describe('migration files', () => {
  it('finds the migrations', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it.each(files)('%s has only -- comments before each statement', (file) => {
    const chunks = readFileSync(join(DIR, file), 'utf8').split('--> statement-breakpoint');
    for (const chunk of chunks) {
      const lines = chunk.split(/\r?\n/);
      const firstSql = lines.findIndex((l) => l.trim() !== '' && !l.trim().startsWith('--'));
      if (firstSql < 0) continue; // comments or whitespace only: harmless
      expect(lines[firstSql]!.trim()).toMatch(FIRST_LINE);
      // A line that opens a new statement while the previous SQL line is unterminated is prose or a
      // fragment glued onto the statement (the 0015 header bug).
      // Function bodies ($$ ... $$) hold nested statements, so only the first line is checked there.
      if (chunk.includes('$$')) continue;
      let previous = '';
      for (const raw of lines.slice(firstSql)) {
        const line = raw.trim();
        if (line === '' || line.startsWith('--')) continue;
        if (previous !== '' && !previous.endsWith(';') && STATEMENT_START.test(line)) {
          expect.fail(`${file}: "${line}" starts a statement after unterminated "${previous}"`);
        }
        previous = line;
      }
    }
  });
});
