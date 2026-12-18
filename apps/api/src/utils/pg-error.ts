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

/** 57014: the statement was cancelled, here by statement_timeout. */
export function isQueryCanceled(err: unknown): boolean {
  return pgErrorCode(err) === '57014';
}

// pg-pool sets no code on these two errors, so they can only be recognised by message. The texts
// are pg-pool's own (the pool is pinned by the lockfile) and a realdb test runs them against the
// real pool, so a rewording turns CI red.
const POOL_TIMEOUT_MESSAGES = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated due to connection timeout',
]);

/**
 * True when pg-pool gave up waiting for a free client or for a new connection to open
 * (connectionTimeoutMillis). `db.execute` wraps it in a DrizzleQueryError and `db.transaction`
 * throws it bare, so the cause chain is walked like pgErrorCode's.
 */
export function isPoolTimeout(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) return false;
    seen.add(current);
    const { message, cause } = current as { message?: unknown; cause?: unknown };
    if (
      current instanceof Error &&
      typeof message === 'string' &&
      POOL_TIMEOUT_MESSAGES.has(message)
    ) {
      return true;
    }
    current = cause;
  }
  return false;
}

export type DbUnavailableReason = 'lock_timeout' | 'statement_timeout' | 'pool_timeout';

/**
 * Why the database could not serve a request in time, or undefined for any other error. These
 * are the errors the pool's timeouts produce; callers answer them with a 503 instead of a 500.
 */
export function dbUnavailableReason(err: unknown): DbUnavailableReason | undefined {
  if (isLockTimeout(err)) return 'lock_timeout';
  if (isQueryCanceled(err)) return 'statement_timeout';
  if (isPoolTimeout(err)) return 'pool_timeout';
  return undefined;
}
