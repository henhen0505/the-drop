import { ValidationError } from './errors';
import { findNulPath } from '../middleware/validate';

/**
 * Cursor-based pagination helpers, per architecture/api-contracts.md:
 * the cursor is an opaque base64-encoded JSON object of the last item's
 * sort key. Clients must not parse it themselves; callers on the server
 * side use encode/decode to round-trip the sort key.
 */

export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;

export function encodeCursor(sortKey: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(sortKey), 'utf8').toString('base64url');
}

/**
 * Decodes a cursor produced by encodeCursor. Cursors arrive as raw query
 * params (a system boundary), so a malformed value must fail loudly with
 * a 400 rather than throwing an uncaught JSON parse error deep in a query
 * builder.
 */
export function decodeCursor<T extends Record<string, unknown> = Record<string, unknown>>(
  cursor: string,
): T {
  let decoded: unknown;

  try {
    const json = Buffer.from(cursor, 'base64url').toString('utf8');
    decoded = JSON.parse(json);
  } catch {
    throw new ValidationError('Invalid pagination cursor', { field: 'cursor' });
  }

  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    throw new ValidationError('Invalid pagination cursor', { field: 'cursor' });
  }

  // A NUL inside the base64 gets past rejectNulInput, and Postgres text rejects it (a 500).
  if (findNulPath(decoded)) {
    throw new ValidationError('Invalid pagination cursor', { field: 'cursor' });
  }

  return decoded as T;
}

/**
 * Parses and clamps a client-supplied `limit` query param to
 * [1, MAX_PAGE_LIMIT], defaulting to DEFAULT_PAGE_LIMIT when absent.
 */
export function parseLimit(rawLimit: unknown): number {
  if (rawLimit === undefined || rawLimit === null || rawLimit === '') {
    return DEFAULT_PAGE_LIMIT;
  }

  const parsed = Number(rawLimit);

  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    throw new ValidationError('limit must be a positive integer', { field: 'limit' });
  }

  return Math.min(parsed, MAX_PAGE_LIMIT);
}

const UUID_CURSOR_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The exact text the encoders write: toISOString (3 fraction digits) or to_char (6), always UTC 'Z'.
const CURSOR_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;

/**
 * True for a timestamp Postgres can cast: the encoder format only, year 0001-9999, and a real calendar
 * date (V8 rolls 02-30 over to 03-02, Postgres rejects it). Date.parse alone accepts year 0000, signed
 * 6-digit years, rolled-over days and trailing junk, each a 500 at the query.
 */
export function isStrictTimestamp(at: string): boolean {
  if (!CURSOR_TIME.test(at)) return false;
  const year = Number(at.slice(0, 4));
  if (year < 1 || year > 9999) return false;
  const parsed = new Date(at);
  if (Number.isNaN(parsed.getTime())) return false;
  return parsed.toISOString().slice(0, 19) === at.slice(0, 19);
}

/**
 * Decodes a keyset cursor made of an ISO timestamp under `field` plus a UUID `id`,
 * rejecting anything else with a 400 instead of letting it reach a query.
 * The timestamp must pass isStrictTimestamp.
 */
export function decodeTimestampIdCursor(cursor: string, field: string): { at: string; id: string } {
  const decoded = decodeCursor(cursor);
  const at = decoded[field];
  const id = decoded.id;
  if (
    typeof at !== 'string' ||
    !isStrictTimestamp(at) ||
    typeof id !== 'string' ||
    !UUID_CURSOR_ID.test(id)
  ) {
    throw new ValidationError('Invalid pagination cursor', { field: 'cursor' });
  }
  return { at, id };
}
