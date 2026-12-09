import { afterEach, describe, expect, it, vi } from 'vitest';

// Wrapped so E1 can feed the generator a known sequence; every other case sees the real one.
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomInt: vi.fn(actual.randomInt) };
});

import { randomInt } from 'node:crypto';
import {
  ADMIN_CODE_TTL_S,
  CODE_RE,
  SELF_CODE_TTL_S,
  formatSignInCode,
  generateSignInCode,
  normalizeSignInCode,
  signInLinkFor,
} from '../../../../src/modules/auth/sign-in-code';

afterEach(() => {
  vi.mocked(randomInt).mockClear();
});

describe('E1: generateSignInCode', () => {
  it('1,000 draws all match CODE_RE (10 Crockford base32 characters)', () => {
    for (let i = 0; i < 1000; i++) {
      expect(generateSignInCode()).toMatch(CODE_RE);
    }
  });

  it('draws each character uniformly from 32 with randomInt, and maps the indexes to the alphabet', () => {
    // 0-9 map to themselves, 10 is A, I is skipped (so 17 is H and 18 is J), 31 is Z.
    const draws = [0, 1, 9, 10, 17, 18, 19, 20, 21, 31];
    const mocked = vi.mocked(randomInt) as unknown as ReturnType<typeof vi.fn>;
    for (const d of draws) mocked.mockReturnValueOnce(d);

    expect(generateSignInCode()).toBe('019AHJKMNZ');
    expect(mocked.mock.calls).toEqual(draws.map(() => [32]));
  });

  it('two draws differ (50 bits)', () => {
    expect(generateSignInCode()).not.toBe(generateSignInCode());
  });
});

describe('E2: normalizeSignInCode', () => {
  it('upper-cases and strips spaces and dashes', () => {
    expect(normalizeSignInCode(' abcde-fghjk ')).toBe('ABCDEFGHJK');
    expect(normalizeSignInCode('abcde fghjk')).toBe('ABCDEFGHJK');
    expect(normalizeSignInCode('ABCDEFGHJK')).toBe('ABCDEFGHJK');
  });

  it('maps i and l to 1 and o to 0, as Crockford does', () => {
    expect(normalizeSignInCode('ilo1234567')).toBe('1101234567');
    expect(normalizeSignInCode('ILO1234567')).toBe('1101234567');
  });

  it('gives null for u, a stray character, 9 characters, 11 characters and nothing', () => {
    expect(normalizeSignInCode('abcdefghju')).toBeNull();
    expect(normalizeSignInCode('ABCDEFGHJU')).toBeNull();
    expect(normalizeSignInCode('ABCDEFGHJ*')).toBeNull();
    expect(normalizeSignInCode('ABCDEFGHJ')).toBeNull();
    expect(normalizeSignInCode('ABCDEFGHJKM')).toBeNull();
    expect(normalizeSignInCode('')).toBeNull();
    expect(normalizeSignInCode(' - ')).toBeNull();
  });
});

describe('E3: formatSignInCode', () => {
  it('shows two groups of five', () => {
    expect(formatSignInCode('ABCDEFGHJK')).toBe('ABCDE-FGHJK');
  });

  it('normalising the display form gives the code back', () => {
    for (let i = 0; i < 50; i++) {
      const code = generateSignInCode();
      expect(normalizeSignInCode(formatSignInCode(code))).toBe(code);
    }
  });
});

describe('E5: signInLinkFor', () => {
  it('carries the code only in the fragment', () => {
    const link = signInLinkFor('https://app.example', 'ABCDEFGHJK');
    expect(link).toBe('https://app.example/sign-in-code#code=ABCDEFGHJK');
    const url = new URL(link);
    expect(url.search).toBe('');
    expect(url.pathname).toBe('/sign-in-code');
    expect(url.pathname).not.toContain('ABCDEFGHJK');
    expect(url.hash).toBe('#code=ABCDEFGHJK');
  });

  it('ignores a path on the configured origin', () => {
    expect(signInLinkFor('https://app.example/base/', 'ABCDEFGHJK')).toBe(
      'https://app.example/sign-in-code#code=ABCDEFGHJK',
    );
  });
});

describe('the TTLs', () => {
  it('are 10 minutes for a code and 24 hours for a link', () => {
    expect(SELF_CODE_TTL_S).toBe(600);
    expect(ADMIN_CODE_TTL_S).toBe(86_400);
  });
});
