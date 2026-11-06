const MAX_CAUSE_DEPTH = 5;

/**
 * Returns the SQLSTATE code of a Postgres error. drizzle-orm wraps driver errors in
 * DrizzleQueryError and keeps the original on `.cause`, so the code may sit a level or
 * two down. Walks the cause chain (bounded, cycle-safe) and returns the first string `code`.
 */
export function pgErrorCode(err: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) return undefined;
    seen.add(current);
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === 'string') return code;
    current = cause;
  }
  return undefined;
}

export function isUniqueViolation(err: unknown): boolean {
  return pgErrorCode(err) === '23505';
}

export function isForeignKeyViolation(err: unknown): boolean {
  return pgErrorCode(err) === '23503';
}
