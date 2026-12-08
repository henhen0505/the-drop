const MAX_CAUSE_DEPTH = 5;
// A SQLSTATE is five characters of digits and upper-case letters. Anything else (an AppError
// 'code', a Node system error like 'ECONNRESET') is not a Postgres code, so keep walking.
// No SQLSTATE class starts with 'E', which excludes 5-letter Node codes (EPIPE, EPERM, EBUSY).
const SQLSTATE = /^(?!E)[0-9A-Z]{5}$/;

/**
 * Returns the SQLSTATE code of a Postgres error. drizzle-orm wraps driver errors in
 * DrizzleQueryError and keeps the original on `.cause`, so the code may sit a level or
 * two down. Walks the cause chain (bounded, cycle-safe) and returns the first SQLSTATE-shaped `code`.
 */
export function pgErrorCode(err: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) return undefined;
    seen.add(current);
    const { code, cause } = current as { code?: unknown; cause?: unknown };
    if (typeof code === 'string' && SQLSTATE.test(code)) return code;
    current = cause;
  }
  return undefined;
}

/**
 * The violated constraint (or index) name of a Postgres error, found the same way as the code.
 * Use it when one SQLSTATE can come from several constraints on the same statement.
 */
export function pgErrorConstraint(err: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) return undefined;
    seen.add(current);
    const { constraint, cause } = current as { constraint?: unknown; cause?: unknown };
    if (typeof constraint === 'string' && constraint !== '') return constraint;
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

export function isCheckViolation(err: unknown): boolean {
  return pgErrorCode(err) === '23514';
}

/** 40P01: the transaction was chosen as a deadlock victim. Retryable. */
export function isDeadlockDetected(err: unknown): boolean {
  return pgErrorCode(err) === '40P01';
}

/** 55P03: lock_timeout expired while waiting for a lock. Retryable. */
export function isLockTimeout(err: unknown): boolean {
  return pgErrorCode(err) === '55P03';
}
