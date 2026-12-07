import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Request, Response } from 'express';
import { findNulPath, validate } from '../../../src/middleware/validate';
import { ValidationError } from '../../../src/utils/errors';

describe('findNulPath', () => {
  it('finds a NUL in a top-level string and reports its path', () => {
    expect(findNulPath('a\u0000b', ['body'])).toEqual({ path: ['body'], reason: 'nul' });
  });

  it('finds a NUL in nested objects and arrays, with the full path', () => {
    const body = { a: { b: [{ c: 'ok' }, { c: 'bad\u0000' }] } };
    expect(findNulPath(body, ['body'])).toEqual({
      path: ['body', 'a', 'b', 1, 'c'],
      reason: 'nul',
    });
  });

  it('finds a NUL in an object key and reports the parent, not the key', () => {
    expect(findNulPath({ x: { 'k\u0000': 1 } }, ['body'])).toEqual({
      path: ['body', 'x'],
      reason: 'nul',
    });
  });

  it('ignores non-strings and clean strings', () => {
    expect(findNulPath({ n: 1, b: true, z: null, u: undefined, s: 'fine', l: [1, 'x'] })).toBe(
      undefined,
    );
    expect(findNulPath(undefined)).toBeUndefined();
  });

  // Containers nest `levels` deep around a clean string leaf.
  const nested = (levels: number): unknown => {
    let v: unknown = 'x';
    for (let i = 0; i < levels; i++) v = { n: v };
    return v;
  };

  it('accepts 21 nested levels and rejects 22 as too deep', () => {
    expect(findNulPath(nested(21))).toBeUndefined();
    expect(findNulPath(nested(22))?.reason).toBe('depth');
  });

  it('still finds a NUL at the deepest accepted level', () => {
    let v: unknown = 'x\u0000';
    for (let i = 0; i < 21; i++) v = { n: v };
    expect(findNulPath(v)?.reason).toBe('nul');
  });
});

describe('validate NUL guard', () => {
  const res = {} as Response;

  it.each(['body', 'query', 'params'] as const)(
    'rejects a NUL in %s before any schema runs',
    (part) => {
      const req = {
        body: {},
        query: {},
        params: {},
        [part]: { f: 'a\u0000' },
      } as unknown as Request;
      const next = vi.fn();
      let caught: unknown;
      try {
        validate({})(req, res, next);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ValidationError);
      const { code, details } = caught as ValidationError;
      expect(code).toBe('VALIDATION_ERROR');
      expect(details).toEqual([{ path: [part, 'f'], message: 'Null characters are not allowed' }]);
      expect(JSON.stringify(details)).not.toContain('\u0000');
      expect(next).not.toHaveBeenCalled();
    },
  );

  it('reports over-deep input with its own message', () => {
    let deep: unknown = 'x';
    for (let i = 0; i < 30; i++) deep = { n: deep };
    const req = { body: deep } as unknown as Request;
    let caught: unknown;
    try {
      validate({})(req, res, vi.fn());
    } catch (err) {
      caught = err;
    }
    expect((caught as ValidationError).details).toEqual([
      expect.objectContaining({ message: 'Input is nested too deeply' }),
    ]);
  });

  it('checks parts the route declares no schema for', () => {
    const req = { body: { email: 'a@b.co' }, query: { q: '\u0000' } } as unknown as Request;
    expect(() => validate({ body: z.object({ email: z.string() }) })(req, res, vi.fn())).toThrow(
      ValidationError,
    );
  });

  it('passes clean input through to the schema', () => {
    const req = { body: { email: 'a@b.co' } } as unknown as Request;
    const next = vi.fn();
    validate({ body: z.object({ email: z.string() }) })(req, res, next);
    expect(next).toHaveBeenCalledOnce();
  });
});
