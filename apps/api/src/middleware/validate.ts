import type { Request, RequestHandler } from 'express';
import type { ZodSchema } from 'zod';
import { ValidationError } from '../utils/errors';

interface ValidationSchemas {
  body?: ZodSchema;
  query?: ZodSchema;
  params?: ZodSchema;
}

// Containers nest at most this deep (the request part itself is depth 0), so 21 levels are walked
// and a 22nd is rejected. Deeper than any real payload, and treated as hostile rather than walked.
const MAX_DEPTH = 20;

export interface NulHit {
  path: (string | number)[];
  reason: 'nul' | 'depth';
}

/**
 * Finds the first string (value or object key) containing U+0000, or input nested past MAX_DEPTH,
 * and returns its zod-style path. Postgres text rejects NUL (22021), so one reaching a query is a
 * user-triggerable 500. Walks arrays and nested objects; non-strings are ignored. A key hit
 * reports its parent's path, so the offending text is never echoed. The path is built only on a
 * hit, by unwinding the recursion.
 */
export function findNulPath(
  value: unknown,
  basePath: (string | number)[] = [],
): NulHit | undefined {
  const hit = walk(value, 0);
  return hit && { path: [...basePath, ...hit.reversed.reverse()], reason: hit.reason };
}

function walk(
  value: unknown,
  depth: number,
): { reversed: (string | number)[]; reason: 'nul' | 'depth' } | undefined {
  if (typeof value === 'string') {
    return value.includes('\u0000') ? { reversed: [], reason: 'nul' } : undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  if (depth > MAX_DEPTH) return { reversed: [], reason: 'depth' };

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = walk(value[i], depth + 1);
      if (hit) {
        hit.reversed.push(i);
        return hit;
      }
    }
    return undefined;
  }

  for (const [key, child] of Object.entries(value)) {
    if (key.includes('\u0000')) return { reversed: [], reason: 'nul' };
    const hit = walk(child, depth + 1);
    if (hit) {
      hit.reversed.push(key);
      return hit;
    }
  }
  return undefined;
}

/** Throws a 400 VALIDATION_ERROR naming the path of the first NUL (or over-deep input) in the given request parts. */
function assertNoNul(req: Request, parts: readonly ('body' | 'query' | 'params')[]): void {
  for (const part of parts) {
    const hit = findNulPath(req[part], [part]);
    if (hit) {
      const message =
        hit.reason === 'depth' ? 'Input is nested too deeply' : 'Null characters are not allowed';
      throw new ValidationError('Request validation failed', [{ path: hit.path, message }]);
    }
  }
}

/**
 * App-level backstop, mounted right after the body parser: a route that forgets `validate` still
 * can't pass a NUL in the body or query to Postgres. Path params only exist once a route matches, so
 * `validate` covers those; text hidden inside an encoding (pagination cursors) is checked where it's
 * decoded.
 */
export const rejectNulInput: RequestHandler = (req, _res, next) => {
  assertNoNul(req, ['body', 'query']);
  next();
};

/**
 * Zod validation middleware factory. Parses/coerces the request against
 * the given schemas and replaces req.body/query/params with the validated
 * result. Throws ZodError on failure, which error-handler.ts formats as a
 * 400 VALIDATION_ERROR.
 *
 * Before any schema runs, the raw body, query and params are scanned for NUL, whether or not the
 * route declares a schema for that part; a hit is a 400 VALIDATION_ERROR naming the field path.
 */
export function validate(schemas: ValidationSchemas): RequestHandler {
  return (req, _res, next) => {
    assertNoNul(req, ['body', 'query', 'params']);

    if (schemas.body) req.body = schemas.body.parse(req.body);
    if (schemas.query) req.query = schemas.query.parse(req.query) as unknown as typeof req.query;
    if (schemas.params)
      req.params = schemas.params.parse(req.params) as unknown as typeof req.params;
    next();
  };
}
