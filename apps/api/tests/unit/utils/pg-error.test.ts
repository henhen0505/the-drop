import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { isForeignKeyViolation, isUniqueViolation, pgErrorCode } from '../../../src/utils/pg-error';

const withCode = (code: string): Error => Object.assign(new Error('pg'), { code });

describe('pgErrorCode', () => {
  it('reads a bare driver error', () => {
    expect(pgErrorCode(withCode('23505'))).toBe('23505');
  });

  it('reads the code through a DrizzleQueryError cause', () => {
    const err = new DrizzleQueryError('insert ...', [], withCode('23503'));
    expect(pgErrorCode(err)).toBe('23503');
  });

  it('returns undefined for non-error values', () => {
    expect(pgErrorCode(undefined)).toBeUndefined();
    expect(pgErrorCode(null)).toBeUndefined();
    expect(pgErrorCode('23505')).toBeUndefined();
    expect(pgErrorCode(42)).toBeUndefined();
  });

  it('returns undefined for an error without a code', () => {
    expect(pgErrorCode(new Error('boom'))).toBeUndefined();
    expect(pgErrorCode(new DrizzleQueryError('q', [], new Error('boom')))).toBeUndefined();
  });

  it('terminates on a cyclic cause chain', () => {
    const a: { cause?: unknown } = {};
    a.cause = a;
    expect(pgErrorCode(a)).toBeUndefined();
  });
});

describe('violation helpers', () => {
  it('matches unique and foreign-key violations, wrapped or bare', () => {
    expect(isUniqueViolation(new DrizzleQueryError('q', [], withCode('23505')))).toBe(true);
    expect(isUniqueViolation(withCode('23503'))).toBe(false);
    expect(isForeignKeyViolation(new DrizzleQueryError('q', [], withCode('23503')))).toBe(true);
    expect(isForeignKeyViolation(withCode('23505'))).toBe(false);
  });
});
