import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BUILD_INFO_PATH, readBuildVersion } from '../../src/build-info';

const SHA = '0123456789abcdef0123456789abcdef01234567';

const dir = mkdtempSync(path.join(tmpdir(), 'build-info-'));
let count = 0;

function fileWith(content: string): string {
  const file = path.join(dir, `build-info-${count++}.json`);
  writeFileSync(file, content);
  return file;
}

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('readBuildVersion', () => {
  it('returns the sha from a file written the way build-api-image.sh writes it', () => {
    expect(readBuildVersion(fileWith(`{"sha":"${SHA}"}\n`))).toBe(SHA);
  });

  it('ignores other fields', () => {
    expect(readBuildVersion(fileWith(JSON.stringify({ sha: SHA, builtAt: 'now' })))).toBe(SHA);
  });

  it('returns null when the file does not exist', () => {
    expect(readBuildVersion(path.join(dir, 'missing.json'))).toBeNull();
  });

  it('returns null when the path is a directory', () => {
    const sub = path.join(dir, 'a-directory');
    mkdirSync(sub);
    expect(readBuildVersion(sub)).toBeNull();
  });

  it.each([
    ['an empty file', ''],
    ['truncated JSON', `{"sha":"${SHA}"`],
    ['a bare string', JSON.stringify(SHA)],
    ['null', 'null'],
    ['an array', JSON.stringify([SHA])],
    ['an object without sha', JSON.stringify({ version: SHA })],
  ])('returns null for %s', (_name, content) => {
    expect(readBuildVersion(fileWith(content))).toBeNull();
  });

  it.each([
    ['uppercase hex', SHA.toUpperCase()],
    ['a short SHA', SHA.slice(0, 7)],
    ['39 characters', SHA.slice(0, 39)],
    ['41 characters', `${SHA}0`],
    ['a non-hex character', `${SHA.slice(0, 39)}g`],
    ['surrounding whitespace', ` ${SHA}\n`],
    ['an empty string', ''],
    ['a number', 1234567],
    ['null', null],
  ])('returns null when sha is %s', (_name, sha) => {
    expect(readBuildVersion(fileWith(JSON.stringify({ sha })))).toBeNull();
  });

  it('reads apps/api/build-info.json by default, where build-api-image.sh writes it', () => {
    expect(BUILD_INFO_PATH).toBe(path.resolve(__dirname, '../../build-info.json'));
  });
});
