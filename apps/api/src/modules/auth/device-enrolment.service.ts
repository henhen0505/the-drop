import { eq, sql, type SQL } from 'drizzle-orm';
import { config } from '../../config/index';
import { db } from '../../db/client';
import { users } from '../../db/schema/users';
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  RateLimitedError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from '../../utils/errors';
import { logger } from '../../utils/logger';
import { pgErrorCode } from '../../utils/pg-error';
import { logAdminAction } from '../admin/audit';
import { hashToken, mintDeviceCookie, safeErrorClass } from './auth.service';
import type { DeviceCookieChange, PresentedDeviceCookies } from './device-cookie';
import { enrolmentCodeHash } from './login-throttle';
import { deviceTrustGrantSql } from './login-throttle-store';
import {
  ADMIN_CODE_TTL_S,
  SELF_CODE_TTL_S,
  generateSignInCode,
  normalizeSignInCode,
} from './sign-in-code';

/**
 * Sign-in codes (self) and sign-in links (admin): architecture/design-login-throttling.md, R4.14 and
 * R4.15. A code gives one browser a device cookie, which is its own 50-guess bucket, without a
 * password. So it is bound to the password it was created under and, for a self code, to a live
 * session, and each one spends the account's mint budget (2 per rolling 24 h).
 *
 * Neither path takes the session lock S. Creation only plain-reads `users` and `refresh_tokens`
 * and writes a new row; a reset that commits first or last is harmless because the row stores a
 * digest of the password hash it was created under, and redemption refuses it once that hash has
 * changed. Everything inside the creation transaction goes through `tx` (session-lock.ts (d)).
 */

export type EnrolmentRequest =
  | { issuedBy: 'self'; userId: string; rawRefreshToken: string | undefined }
  | { issuedBy: 'admin'; userId: string; adminId: string };

const GOOGLE_ONLY_MESSAGE = "This account signs in with Google, so it doesn't use sign-in codes.";
const BUDGET_MESSAGE =
  'This account already added 2 new devices in the last 24 hours. Try again later.';
const INVALID_CODE_MESSAGE = 'Invalid or expired code';
const SESSION_GONE_MESSAGE = 'Session ended';

// Thrown inside the transaction callback so drizzle rolls the grant back with the rest. Returning
// an outcome from the callback would commit the grant.
class GrantRefused extends Error {}
class NotInserted extends Error {}

/**
 * One INSERT ... SELECT: the digest is computed by Postgres from the hash it reads in this
 * statement's snapshot. A self code also needs a live head in the family of the presented refresh
 * token, which must belong to this user: the presented token itself must be live, or ROTATED within
 * the reuse grace (the same window rotation honours), so a stale token of a live family proves nothing.
 */
function insertEnrolmentSql(
  codeHash: string,
  userId: string,
  issuedBy: 'self' | 'admin',
  ttlSeconds: number,
  refreshTokenHash: string | undefined,
): SQL {
  const graceCutoff = new Date(Date.now() - config.jwt.refreshReuseGraceSeconds * 1000);
  const liveSession =
    refreshTokenHash === undefined
      ? sql``
      : sql`AND EXISTS (
        SELECT 1
        FROM refresh_tokens p
        JOIN refresh_tokens h ON h.family_id = p.family_id
        WHERE p.token_hash = ${refreshTokenHash} AND p.user_id = u.id
          AND (p.revoked_at IS NULL
               OR (p.revoked_reason = 'ROTATED' AND p.revoked_at > ${graceCutoff.toISOString()}::timestamptz))
          AND h.revoked_at IS NULL AND h.expires_at > clock_timestamp())`;
  return sql`
    INSERT INTO device_enrolments (code_hash, user_id, issued_by, password_digest, expires_at)
    SELECT ${codeHash}::text, u.id, ${issuedBy}::text,
           encode(sha256(convert_to(u.password_hash, 'UTF8')), 'hex'),
           clock_timestamp() + ${ttlSeconds}::int * interval '1 second'
    FROM users u
    WHERE u.id = ${userId}::uuid
      AND u.password_hash IS NOT NULL
      ${liveSession}
    RETURNING expires_at`;
}

/**
 * One autocommit statement. The email, the single-use and expiry checks and the password-digest
 * match are all in the UPDATE's predicate, so a wrong email leaves the code unused, and the row it
 * returns holds the hash the digest matched: the cookie is minted from it and from nothing else.
 */
function redeemEnrolmentSql(codeHash: string, email: string): SQL {
  return sql`
    UPDATE device_enrolments e SET used_at = clock_timestamp()
    FROM users u
    WHERE e.code_hash = ${codeHash}
      AND e.used_at IS NULL
      AND e.expires_at > clock_timestamp()
      AND u.id = e.user_id
      AND u.email = ${email}
      AND u.password_hash IS NOT NULL
      AND e.password_digest = encode(sha256(convert_to(u.password_hash, 'UTF8')), 'hex')
    RETURNING u.id AS id, u.email AS email, u.password_hash AS password_hash`;
}

/**
 * Creates a code. A plain read before the transaction gives the 401, 403, 404 and 409 without
 * spending a grant. In the transaction: the grant (via `tx`), the INSERT ... SELECT, and for an
 * admin the audit row. Any failure there throws, so the grant rolls back. Logs carry the user id and
 * the kind, never the code, its hash, the email or the refresh token.
 */
export async function createEnrolment(
  req: EnrolmentRequest,
): Promise<{ code: string; expiresAt: Date; accountEmail: string }> {
  const { issuedBy, userId } = req;
  const sessionGone = () => new UnauthorizedError(SESSION_GONE_MESSAGE);

  if (req.issuedBy === 'self' && !req.rawRefreshToken) {
    logger.info(
      { event: 'device_enrolment', outcome: 'session_gone', issuedBy },
      'No refresh cookie',
    );
    throw sessionGone();
  }

  let account: { email: string; hasPassword: boolean; role: string } | undefined;
  try {
    [account] = await db
      .select({
        email: users.email,
        hasPassword: sql<boolean>`${users.passwordHash} is not null`,
        role: users.role,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
  } catch (err) {
    // The same safe line and 503 as the rest of this path: a driver error can carry parameters.
    logger.error(
      {
        event: 'device_enrolment',
        outcome: 'store_error',
        code: pgErrorCode(err),
        errorClass: safeErrorClass(err),
      },
      'Sign-in code store failed',
    );
    throw new ServiceUnavailableError();
  }
  if (!account) {
    if (req.issuedBy === 'self') {
      logger.info(
        { event: 'device_enrolment', outcome: 'session_gone', issuedBy, userId },
        'No such user',
      );
      throw sessionGone();
    }
    throw new NotFoundError('User not found');
  }
  // The admin UI hides the button for these too. An admin's own sign-in is not something a stolen
  // admin token should be able to recover.
  if (req.issuedBy === 'admin' && account.role === 'ADMIN') {
    throw new ForbiddenError('Sign-in links are not available for admin accounts');
  }
  if (!account.hasPassword) {
    throw new ConflictError(GOOGLE_ONLY_MESSAGE);
  }

  const code = generateSignInCode();
  const codeHash = enrolmentCodeHash(code);
  const ttl = req.issuedBy === 'self' ? SELF_CODE_TTL_S : ADMIN_CODE_TTL_S;
  const refreshTokenHash = req.issuedBy === 'self' ? hashToken(req.rawRefreshToken!) : undefined;

  let expiresAt: Date;
  try {
    expiresAt = await db.transaction(async (tx) => {
      const grant = await tx.execute(deviceTrustGrantSql(userId));
      if (grant.rows.length === 0) throw new GrantRefused();

      const inserted = await tx.execute<{ expires_at: Date | string }>(
        insertEnrolmentSql(codeHash, userId, issuedBy, ttl, refreshTokenHash),
      );
      const row = inserted.rows[0];
      if (!row) throw new NotInserted();

      if (req.issuedBy === 'admin') {
        await logAdminAction(tx, {
          adminId: req.adminId,
          action: 'device_enrolment_issued',
          targetType: 'user',
          targetId: userId,
        });
      }
      return new Date(row.expires_at);
    });
  } catch (err) {
    if (err instanceof GrantRefused) {
      logger.info(
        { event: 'device_enrolment', outcome: 'grant_refused', issuedBy, userId },
        'Grant refused',
      );
      throw new RateLimitedError(BUDGET_MESSAGE);
    }
    if (err instanceof NotInserted) {
      logger.info(
        { event: 'device_enrolment', outcome: 'session_gone', issuedBy, userId },
        'Nothing inserted',
      );
      if (req.issuedBy === 'self') throw sessionGone();
      throw new ConflictError(GOOGLE_ONLY_MESSAGE);
    }
    if (err instanceof AppError) throw err;
    // A code or a class only: a driver error's message and parameters can carry the hash or the email.
    logger.error(
      {
        event: 'device_enrolment',
        outcome: 'store_error',
        code: pgErrorCode(err),
        errorClass: safeErrorClass(err),
      },
      'Sign-in code store failed',
    );
    throw new ServiceUnavailableError();
  }

  logger.info(
    { event: 'device_enrolment', outcome: 'created', issuedBy, userId },
    'Sign-in code created',
  );
  return { code, expiresAt, accountEmail: account.email };
}

/**
 * Redeems a code for a device cookie. `email` is what emailSchema produced. Every miss is the same
 * 400. The cookie is minted in memory from the row the UPDATE returned; nothing is read again.
 */
export async function redeemEnrolment(
  email: string,
  rawCode: string,
  presented: PresentedDeviceCookies,
): Promise<{ device: DeviceCookieChange }> {
  const invalid = () => new ValidationError(INVALID_CODE_MESSAGE);

  const code = normalizeSignInCode(rawCode);
  if (code === null) {
    logger.info({ event: 'device_enrolment', outcome: 'failed' }, 'Sign-in code not accepted');
    throw invalid();
  }

  let rows: Array<{ id: string; email: string; password_hash: string }>;
  try {
    ({ rows } = await db.execute<{ id: string; email: string; password_hash: string }>(
      redeemEnrolmentSql(enrolmentCodeHash(code), email),
    ));
  } catch (err) {
    // A code or a class only: a driver error's parameters carry the email and the code's hash.
    logger.error(
      {
        event: 'device_enrolment',
        outcome: 'store_error',
        code: pgErrorCode(err),
        errorClass: safeErrorClass(err),
      },
      'Sign-in code store failed',
    );
    throw new ServiceUnavailableError();
  }

  const row = rows[0];
  if (!row) {
    logger.info({ event: 'device_enrolment', outcome: 'failed' }, 'Sign-in code not accepted');
    throw invalid();
  }

  const device = mintDeviceCookie(presented, row.email, row.password_hash);
  if (device.set === null) {
    // Unreachable: row.email passed emailSchema through `u.email = $2`. The code stays burned.
    logger.warn(
      { event: 'device_enrolment', outcome: 'mint_failed', userId: row.id },
      'Device cookie not minted',
    );
    throw invalid();
  }
  logger.info(
    { event: 'device_enrolment', outcome: 'redeemed', userId: row.id },
    'Sign-in code redeemed',
  );
  return { device };
}
