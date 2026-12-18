import { DrizzleQueryError } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import {
  pgErrorConstraint,
  isCheckViolation,
  isDeadlockDetected,
  isForeignKeyViolation,
  isUniqueViolation,
  dbUnavailableReason,
  isPoolTimeout,
  isQueryCanceled,
  pgErrorCode,
} from '../../../src/utils/pg-error';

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

  it('skips a code that is not SQLSTATE-shaped and finds the real one below it', () => {
    const wrapper = Object.assign(new Error('app'), {
      code: 'FORBIDDEN',
      cause: withCode('40P01'),
    });
    expect(pgErrorCode(wrapper)).toBe('40P01');
    const system = Object.assign(new Error('net'), {
      code: 'ECONNRESET',
      cause: withCode('23505'),
    });
    expect(pgErrorCode(system)).toBe('23505');
  });

  it('returns undefined when only non-SQLSTATE codes are present', () => {
    expect(pgErrorCode(withCode('ECONNRESET'))).toBeUndefined();
    expect(pgErrorCode(withCode('23505 '))).toBeUndefined();
    expect(pgErrorCode(withCode('23p01'))).toBeUndefined();
    expect(pgErrorCode(withCode(''))).toBeUndefined();
  });

  it('does not mistake 5-letter Node codes for SQLSTATEs', () => {
    for (const code of ['EPIPE', 'EPERM', 'EBUSY']) {
      const wrapper = Object.assign(new Error('sys'), { code, cause: withCode('23505') });
      expect(pgErrorCode(wrapper)).toBe('23505');
      expect(pgErrorCode(withCode(code))).toBeUndefined();
    }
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

describe('isDeadlockDetected', () => {
  it('matches 40P01, wrapped or bare, and nothing else', () => {
    expect(isDeadlockDetected(withCode('40P01'))).toBe(true);
    expect(isDeadlockDetected(new DrizzleQueryError('q', [], withCode('40P01')))).toBe(true);
    expect(isDeadlockDetected(withCode('40001'))).toBe(false);
    expect(isDeadlockDetected(new Error('deadlock'))).toBe(false);
  });
});

describe('isCheckViolation', () => {
  it('matches 23514, wrapped or bare, and nothing else', () => {
    expect(isCheckViolation(withCode('23514'))).toBe(true);
    expect(isCheckViolation(new DrizzleQueryError('q', [], withCode('23514')))).toBe(true);
    expect(isCheckViolation(withCode('23505'))).toBe(false);
    expect(isCheckViolation(new Error('check'))).toBe(false);
  });
});

describe('pgErrorConstraint', () => {
  const pg = Object.assign(new Error('dup'), { code: '23505', constraint: 'uq_x' });

  it('reads a bare error and a DrizzleQueryError-wrapped one', () => {
    expect(pgErrorConstraint(pg)).toBe('uq_x');
    expect(pgErrorConstraint(new DrizzleQueryError('q', [], pg))).toBe('uq_x');
  });

  it('returns undefined for non-errors, a missing or non-string constraint, and cycles', () => {
    expect(pgErrorConstraint(undefined)).toBeUndefined();
    expect(pgErrorConstraint('uq_x')).toBeUndefined();
    expect(pgErrorConstraint(new Error('boom'))).toBeUndefined();
    expect(pgErrorConstraint(Object.assign(new Error('x'), { constraint: 5 }))).toBeUndefined();
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    expect(pgErrorConstraint(loop)).toBeUndefined();
  });
});

describe('isQueryCanceled', () => {
  it('matches 57014 at the root and under a DrizzleQueryError', () => {
    expect(isQueryCanceled(withCode('57014'))).toBe(true);
    expect(isQueryCanceled(new DrizzleQueryError('q', [], withCode('57014')))).toBe(true);
    expect(isQueryCanceled(withCode('55P03'))).toBe(false);
    expect(isQueryCanceled(new Error('canceling statement due to statement timeout'))).toBe(false);
  });
});

describe('isPoolTimeout', () => {
  const acquire = new Error('timeout exceeded when trying to connect');
  const connect = new Error('Connection terminated due to connection timeout');

  it("matches pg-pool's two timeout messages at the root (the db.transaction path)", () => {
    expect(isPoolTimeout(acquire)).toBe(true);
    expect(isPoolTimeout(connect)).toBe(true);
  });

  it('matches them under a DrizzleQueryError cause (the db.execute path)', () => {
    expect(isPoolTimeout(new DrizzleQueryError('select ...', ['p'], acquire))).toBe(true);
    expect(isPoolTimeout(new DrizzleQueryError('select ...', ['p'], connect))).toBe(true);
  });

  it('matches nothing else', () => {
    expect(isPoolTimeout(new Error('timeout exceeded'))).toBe(false);
    expect(isPoolTimeout(new Error('connection timeout'))).toBe(false);
    expect(isPoolTimeout(new Error('Connection terminated unexpectedly'))).toBe(false);
    expect(isPoolTimeout(withCode('57014'))).toBe(false);
    expect(isPoolTimeout('timeout exceeded when trying to connect')).toBe(false);
    expect(isPoolTimeout(undefined)).toBe(false);
  });

  it('survives a cause cycle', () => {
    const a: { cause?: unknown } = {};
    a.cause = a;
    expect(isPoolTimeout(a)).toBe(false);
  });
});

describe('dbUnavailableReason', () => {
  it('names the three timeout shapes and nothing else', () => {
    expect(dbUnavailableReason(withCode('55P03'))).toBe('lock_timeout');
    expect(dbUnavailableReason(new DrizzleQueryError('q', [], withCode('55P03')))).toBe(
      'lock_timeout',
    );
    expect(dbUnavailableReason(withCode('57014'))).toBe('statement_timeout');
    expect(dbUnavailableReason(new Error('timeout exceeded when trying to connect'))).toBe(
      'pool_timeout',
    );
    expect(dbUnavailableReason(withCode('40P01'))).toBeUndefined();
    expect(dbUnavailableReason(withCode('23505'))).toBeUndefined();
    expect(dbUnavailableReason(new Error('boom'))).toBeUndefined();
  });
});
