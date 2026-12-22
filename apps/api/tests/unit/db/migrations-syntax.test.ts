import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = join(__dirname, '../../../src/db/migrations');
// DDL only: UPDATE and INSERT legitimately follow an open paren or WITH clause.
const STATEMENT_START = /^(ALTER|CREATE|DROP)\b/i;
const FIRST_LINE =
  /^(ALTER|CREATE|DROP|INSERT|UPDATE|DELETE|DO|WITH|COMMENT|GRANT|REVOKE|TRUNCATE)\b/i;
const files = readdirSync(DIR).filter((f) => f.endsWith('.sql'));

/**
 * Blanks everything that is not top-level SQL: comments, string literals, quoted identifiers and
 * dollar-quoted bodies (DO blocks, function bodies, where BEGIN and END are plpgsql, not
 * transaction control). What is left is split into statements on ';'.
 */
function topLevelStatements(sql: string): string[] {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const rest = sql.slice(i);
    // A '$tag$' right after an identifier character ('a$b$') is part of the identifier.
    const afterIdentifier = i > 0 && /[A-Za-z0-9_$]/.test(sql[i - 1]!);
    const dollar = afterIdentifier ? null : /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(rest);
    let end = -1;
    if (rest.startsWith('--')) {
      const nl = rest.indexOf('\n');
      end = nl < 0 ? rest.length : nl;
    } else if (rest.startsWith('/*')) {
      const close = rest.indexOf('*/', 2);
      end = close < 0 ? rest.length : close + 2;
    } else if (dollar) {
      const close = rest.indexOf(dollar[0], dollar[0].length);
      end = close < 0 ? rest.length : close + dollar[0].length;
    } else if (rest[0] === "'" || rest[0] === '"') {
      const quote = rest[0];
      // E'...' strings treat backslash as an escape: E'a\'b' is one string.
      const escapes =
        quote === "'" && /[eE]/.test(sql[i - 1] ?? '') && !/[A-Za-z0-9_$]/.test(sql[i - 2] ?? '');
      let j = 1;
      while (j < rest.length) {
        if (escapes && rest[j] === '\\') j += 2;
        else if (rest[j] === quote && rest[j + 1] === quote)
          j += 2; // '' and "" escapes
        else if (rest[j] === quote) break;
        else j += 1;
      }
      end = Math.min(j + 1, rest.length);
    }
    if (end < 0) {
      out += rest[0];
      i += 1;
    } else {
      out += ' ';
      i += end;
    }
  }
  return out.split(';').map((statement) => statement.trim());
}

// Each of these ends the batch's transaction early, starts another, or cannot run inside one.
// END is COMMIT's synonym, ABORT is ROLLBACK's; COMMIT/ROLLBACK also cover their WORK, TRANSACTION,
// AND CHAIN and TO SAVEPOINT forms. Only a statement that STARTS with the word counts, so a CASE ...
// END expression never matches.
// Known false positives, loud and harmless: a BEGIN ATOMIC function body and REFRESH MATERIALIZED
// VIEW CONCURRENTLY (Postgres runs it in a transaction). Rewrite the migration or relax the rule.
const BATCH_BREAKER =
  /^(COMMIT|ROLLBACK|END|ABORT|BEGIN|START\s+TRANSACTION|VACUUM|SAVEPOINT|RELEASE)\b/i;

/** The first words of every top-level statement that cannot sit in the migrator's transaction. */
function batchBreakers(sql: string): string[] {
  const found: string[] = [];
  for (const statement of topLevelStatements(sql)) {
    if (BATCH_BREAKER.test(statement)) found.push(statement.split(/\s+/).slice(0, 2).join(' '));
    if (/\bCONCURRENTLY\b/i.test(statement)) found.push('CONCURRENTLY');
  }
  return found;
}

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

  // The boot-time migrator applies every pending file in ONE transaction (db/migrate.ts). A
  // CONCURRENTLY or VACUUM statement can't run in one, and a COMMIT, ROLLBACK, END or ABORT inside
  // a file would end the batch halfway and void the all-or-nothing guarantee.
  it.each(files)('%s has nothing that cannot run inside the migrator transaction', (file) => {
    expect(batchBreakers(readFileSync(join(DIR, file), 'utf8'))).toEqual([]);
  });
});

describe('batchBreakers (the lint itself)', () => {
  it.each([
    ['COMMIT;', ['COMMIT']],
    ['COMMIT WORK;', ['COMMIT WORK']],
    ['commit transaction and chain;', ['commit transaction']],
    ['ROLLBACK;', ['ROLLBACK']],
    ['ROLLBACK WORK;', ['ROLLBACK WORK']],
    ['ROLLBACK TO SAVEPOINT a;', ['ROLLBACK TO']],
    ['END;', ['END']],
    ['END TRANSACTION;', ['END TRANSACTION']],
    ['end work;', ['end work']],
    ['ABORT;', ['ABORT']],
    ['BEGIN;', ['BEGIN']],
    ['START TRANSACTION;', ['START TRANSACTION']],
    ['start\n  transaction isolation level serializable;', ['start transaction']],
    ['VACUUM users;', ['VACUUM users']],
    ['VACUUM (ANALYZE);', ['VACUUM (ANALYZE)']],
    ['CREATE INDEX CONCURRENTLY i ON t (c);', ['CONCURRENTLY']],
    ['SAVEPOINT a;', ['SAVEPOINT a']],
    ['CREATE TABLE t (id int);\nEND;', ['END']],
    ['CREATE TABLE t (id int);\n-- fine\nCOMMIT', ['COMMIT']],
    ['DO $$ BEGIN NULL; END $$;\nCOMMIT;', ['COMMIT']],
    ['/* c */ COMMIT;', ['COMMIT']],
    ["INSERT INTO t (c) VALUES (E'a\\'b');\nCOMMIT;", ['COMMIT']],
    ["INSERT INTO t (c) VALUES (e'it\\\\');\nCOMMIT;", ['COMMIT']],
    ['CREATE TABLE a$b$ (id int);\nCOMMIT;', ['COMMIT']],
  ])('rejects %j', (sql, expected) => {
    expect(batchBreakers(sql)).toEqual(expected);
  });

  it.each([
    ['CASE ... END inside a statement', 'UPDATE t SET c = CASE WHEN a THEN 1 ELSE 2 END WHERE b;'],
    [
      'CASE ... END that starts a line',
      'UPDATE t SET c = CASE\n  WHEN a THEN 1\n  ELSE 2\nEND\nWHERE b;',
    ],
    ['END in a DO block', 'DO $$\nBEGIN\n  IF true THEN NULL; END IF;\nEND\n$$;'],
    ['END $$ and a COMMIT inside a tagged body', 'DO $fn$ BEGIN COMMIT; END $fn$;'],
    [
      'a function body',
      'CREATE FUNCTION f() RETURNS int AS $$ BEGIN RETURN 1; END; $$ LANGUAGE plpgsql;',
    ],
    ['the word in a string', "INSERT INTO t (c) VALUES ('COMMIT; END; VACUUM');"],
    ['an escaped quote before a word', "INSERT INTO t (c) VALUES ('it''s; COMMIT');"],
    ['the word in a comment', '-- COMMIT;\n/* END; */\nSELECT 1;'],
    ['an identifier named like a keyword', 'ALTER TABLE t RENAME COLUMN "end" TO finished;'],
    ['a column called begin_at', 'ALTER TABLE t ADD COLUMN begin_at timestamptz;'],
    ['a positional parameter', 'SELECT $1;'],
    [
      'an E string with an escaped quote around a keyword',
      "INSERT INTO t (c) VALUES (E'a\\'; COMMIT; \\'b');",
    ],
    ['a plain string ending in a backslash', "INSERT INTO t (c) VALUES ('a\\');\nSELECT 1;"],
  ])('accepts %s', (_name, sql) => {
    expect(batchBreakers(sql)).toEqual([]);
  });
});
