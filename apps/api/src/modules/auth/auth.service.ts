import { randomBytes, createHash } from 'node:crypto';
import bcrypt from 'bcrypt';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { UserRole } from '@the-drop/types';
import { config } from '../../config/index';
import { db, type Database } from '../../db/client';
import { users } from '../../db/schema/users';
import { refreshTokens, passwordResetTokens, type RefreshRevokeReason } from '../../db/schema/auth';
import { logger } from '../../utils/logger';
import { isCheckViolation, isDeadlockDetected, isUniqueViolation } from '../../utils/pg-error';
import { emailSchema } from './auth.validation';
import {
  ConflictError,
  NotImplementedError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from '../../utils/errors';

const SALT_ROUNDS = 12;

// Pre-computed bcrypt hash of a random string. Compared against on every
// "user not found" login attempt so the response timing is identical to a
// real password check, preventing account enumeration via timing.
const DUMMY_HASH = '$2b$12$LJ3m4ys3Gz4kuoBLhLDmZuGPOHZFQFhSx/Z5XsN9ZBcEJC3q1kTi2';

const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000; // 1 hour

type UserRow = typeof users.$inferSelect;

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  avatarUrl: string | null;
}

export interface AuthResult {
  user: AuthUser;
  accessToken: string;
  refreshToken: string;
}

export interface AccessTokenPayload {
  sub: string;
  email: string;
  role: UserRole;
}

function toAuthUser(user: UserRow): AuthUser {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    role: user.role,
    avatarUrl: user.avatarUrl,
  };
}

function hashToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex');
}

export function signAccessToken(payload: AccessTokenPayload): string {
  return jwt.sign(payload, config.jwt.secret, {
    algorithm: 'HS256',
    // JWT_ACCESS_EXPIRY is validated as a string at config load; it's on the
    // operator to keep it in `ms`-compatible format (e.g. '15m').
    expiresIn: config.jwt.accessExpiry as SignOptions['expiresIn'],
  });
}

export function verifyAccessToken(token: string): AccessTokenPayload {
  const decoded = jwt.verify(token, config.jwt.secret, { algorithms: ['HS256'] });
  if (typeof decoded === 'string') {
    throw new UnauthorizedError('Invalid access token');
  }

  const { sub, email, role } = decoded;
  if (typeof sub !== 'string' || typeof email !== 'string' || typeof role !== 'string') {
    throw new UnauthorizedError('Invalid access token payload');
  }

  return { sub, email, role: role as UserRole };
}

/** The pool-backed client, or the handle passed to a db.transaction callback. */
type Executor = Database | Parameters<Parameters<Database['transaction']>[0]>[0];

export async function createRefreshToken(
  userId: string,
  executor: Executor = db,
): Promise<{ rawToken: string; expiresAt: Date }> {
  const rawToken = randomBytes(64).toString('hex');
  const expiresAt = new Date(Date.now() + config.jwt.refreshDays * 24 * 60 * 60 * 1000);

  await executor.insert(refreshTokens).values({
    userId,
    tokenHash: hashToken(rawToken),
    expiresAt,
  });

  return { rawToken, expiresAt };
}

// Both helpers skip rows that are already revoked, so a later call can't overwrite the original
// revoked_at / revoked_reason (the reuse grace reads them).
export async function revokeRefreshToken(
  tokenHash: string,
  reason: RefreshRevokeReason,
): Promise<void> {
  await db
    .update(refreshTokens)
    .set({ revokedAt: new Date(), revokedReason: reason })
    .where(and(eq(refreshTokens.tokenHash, tokenHash), isNull(refreshTokens.revokedAt)));
}

export async function revokeAllUserTokens(
  userId: string,
  reason: RefreshRevokeReason,
  executor: Executor = db,
): Promise<void> {
  await executor
    .update(refreshTokens)
    .set({ revokedAt: new Date(), revokedReason: reason })
    .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
}

async function issueAuthResult(user: UserRow): Promise<AuthResult> {
  const accessToken = signAccessToken({ sub: user.id, email: user.email, role: user.role });
  const { rawToken } = await createRefreshToken(user.id);

  return {
    user: toAuthUser(user),
    accessToken,
    refreshToken: rawToken,
  };
}

async function findUserByEmail(email: string): Promise<UserRow | undefined> {
  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  return user;
}

export interface RegisterInput {
  email: string;
  password: string;
  displayName: string;
}

export async function registerUser(data: RegisterInput): Promise<AuthResult> {
  const existing = await findUserByEmail(data.email);
  if (existing) {
    throw new ConflictError('An account with this email already exists');
  }

  const passwordHash = await bcrypt.hash(data.password, SALT_ROUNDS);

  const [user] = await db
    .insert(users)
    .values({
      email: data.email,
      passwordHash,
      displayName: data.displayName,
    })
    .returning();

  if (!user) {
    throw new Error('Failed to create user');
  }

  return issueAuthResult(user);
}

export interface LoginInput {
  email: string;
  password: string;
}

export async function loginUser(data: LoginInput): Promise<AuthResult> {
  const user = await findUserByEmail(data.email);

  if (!user) {
    // Run a bcrypt compare against a dummy hash so this branch takes the
    // same time as a real password mismatch (timing-safe against account
    // enumeration).
    await bcrypt.compare(data.password, DUMMY_HASH);
    throw new UnauthorizedError('Invalid email or password');
  }

  if (!user.passwordHash) {
    await bcrypt.compare(data.password, DUMMY_HASH);
    throw new UnauthorizedError('Invalid email or password');
  }

  const valid = await bcrypt.compare(data.password, user.passwordHash);
  if (!valid) {
    throw new UnauthorizedError('Invalid email or password');
  }

  return issueAuthResult(user);
}

type RotationOutcome =
  | { kind: 'rotated'; user: UserRow; rawToken: string }
  | { kind: 'invalid' }
  | { kind: 'expired' }
  | { kind: 'superseded' }
  | { kind: 'reuse'; userId: string };

/**
 * Rotation is one conditional UPDATE inside a transaction. Under READ COMMITTED the loser of two
 * concurrent rotations waits for the winner's commit, re-checks `revoked_at IS NULL` against the
 * new row version and matches nothing, so exactly one caller wins. The transaction returns an
 * outcome instead of throwing: an error thrown inside it would roll back any revoke-all done
 * there, so reuse is acted on after the commit.
 */
export async function rotateRefreshToken(rawOldToken: string): Promise<AuthResult> {
  const tokenHash = hashToken(rawOldToken);

  const outcome = await db.transaction(async (tx): Promise<RotationOutcome> => {
    // App clock, not SQL now(): expiresAt is app-clock too.
    const now = new Date();

    const [won] = await tx
      .update(refreshTokens)
      .set({ revokedAt: now, revokedReason: 'ROTATED' })
      .where(
        and(
          eq(refreshTokens.tokenHash, tokenHash),
          isNull(refreshTokens.revokedAt),
          gt(refreshTokens.expiresAt, now),
        ),
      )
      .returning({ userId: refreshTokens.userId });

    if (won) {
      // Re-read the user so the new access token carries the CURRENT database role.
      const [user] = await tx.select().from(users).where(eq(users.id, won.userId)).limit(1);
      if (!user) {
        return { kind: 'invalid' };
      }
      const { rawToken } = await createRefreshToken(user.id, tx);
      return { kind: 'rotated', user, rawToken };
    }

    const [tokenRow] = await tx
      .select()
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1);

    if (!tokenRow) {
      return { kind: 'invalid' };
    }
    if (!tokenRow.revokedAt) {
      return { kind: 'expired' };
    }

    const graceMs = config.jwt.refreshReuseGraceSeconds * 1000;
    if (
      graceMs > 0 &&
      tokenRow.revokedReason === 'ROTATED' &&
      now.getTime() - tokenRow.revokedAt.getTime() <= graceMs
    ) {
      return { kind: 'superseded' };
    }
    return { kind: 'reuse', userId: tokenRow.userId };
  });

  switch (outcome.kind) {
    case 'rotated':
      return {
        user: toAuthUser(outcome.user),
        accessToken: signAccessToken({
          sub: outcome.user.id,
          email: outcome.user.email,
          role: outcome.user.role,
        }),
        refreshToken: outcome.rawToken,
      };
    case 'expired':
      throw new UnauthorizedError('Refresh token expired');
    case 'superseded':
      logger.info({ event: 'refresh', outcome: 'superseded' }, 'Refresh token already rotated');
      throw new UnauthorizedError('Refresh token already rotated', { reason: 'ROTATED_RECENTLY' });
    case 'reuse':
      // Reuse of a revoked token outside the grace window: treat as compromise and kill every
      // session for this user. Runs after the transaction has committed.
      logger.warn({ userId: outcome.userId }, 'Refresh token reuse detected');
      try {
        await revokeAllUserTokens(outcome.userId, 'REUSE_DETECTED');
      } catch (err) {
        // The caller must still get a 401; a 500 here would hide that the token was refused.
        logger.error(
          { userId: outcome.userId, err },
          'Failed to revoke sessions after reuse detection',
        );
      }
      throw new UnauthorizedError('Invalid refresh token');
    case 'invalid':
      throw new UnauthorizedError('Invalid refresh token');
  }
}

export interface GoogleAuthResult extends AuthResult {
  isNewUser: boolean;
}

const GOOGLE_FAILED_MESSAGE = 'Google sign-in failed. Please try again.';
const GOOGLE_COLLISION_MESSAGE =
  'An account with this email already exists. Sign in with the method you used to create it.';
const GOOGLE_EMAIL_UNUSABLE_MESSAGE = "This Google account's email address can't be used here";
const DISPLAY_NAME_MAX = 100;

type GoogleRejectReason = 'audience_mismatch' | 'expired' | 'signature' | 'malformed' | 'other';

// One client per process. It holds no per-request state beyond the cached Google signing keys,
// which are public. Rebuilt only if the configured client ID changes.
let googleClient: { clientId: string; client: OAuth2Client } | undefined;

function getGoogleClient(clientId: string): OAuth2Client {
  if (!googleClient || googleClient.clientId !== clientId) {
    googleClient = { clientId, client: new OAuth2Client(clientId) };
  }
  return googleClient.client;
}

/**
 * Maps a verifyIdToken failure to a coarse category for logging. Matches on library message
 * prefixes only; anything unrecognized is 'other'. The message itself is never returned or
 * logged (it can embed the token or payload), and this function never throws.
 */
function classifyGoogleError(err: unknown): GoogleRejectReason {
  try {
    const message = (err as { message?: unknown } | null | undefined)?.message;
    if (typeof message !== 'string') return 'other';
    if (message.startsWith('Wrong recipient')) return 'audience_mismatch';
    if (message.startsWith('Token used too late')) return 'expired';
    if (message.startsWith('Invalid token signature') || message.startsWith('No pem found')) {
      return 'signature';
    }
    if (message.startsWith('Wrong number of segments') || message.startsWith("Can't parse token")) {
      return 'malformed';
    }
    return 'other';
  } catch {
    return 'other';
  }
}

// eslint-disable-next-line no-control-regex
const C0_CONTROL = /[\u0000-\u001f]/;

function controlCharsToSpace(value: string): string {
  return value.replace(new RegExp(C0_CONTROL.source, 'g'), ' ');
}

/** Caps at DISPLAY_NAME_MAX UTF-16 units (what zod's max() counts) without splitting a surrogate pair. */
function truncateDisplayName(value: string): string {
  // Control characters (NUL included, which Postgres text rejects) have no place in a display name.
  value = controlCharsToSpace(value).replace(/\s+/g, ' ').trim();
  if (value.length <= DISPLAY_NAME_MAX) return value;
  const last = value.charCodeAt(DISPLAY_NAME_MAX - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? DISPLAY_NAME_MAX - 1 : DISPLAY_NAME_MAX;
  return value.slice(0, end);
}

/**
 * The account is identified by the ID token's `sub` only. A row found by email is never signed
 * in: it is a collision (409). Sessions are issued only for a `google_id = sub` match or for a
 * row this request inserted. Nothing from the Google library (message, stack, payload) or the
 * token is logged or returned.
 */
export async function loginOrRegisterWithGoogle(idToken: string): Promise<GoogleAuthResult> {
  const clientId = config.google.clientId;
  if (!clientId) {
    throw new NotImplementedError('Google sign-in is not configured on this server');
  }

  const client = getGoogleClient(clientId);

  try {
    await client.getFederatedSignonCertsAsync();
  } catch {
    logger.error({ event: 'google_sign_in', outcome: 'unavailable' }, 'Google sign-in unavailable');
    throw new ServiceUnavailableError('Google sign-in is temporarily unavailable.');
  }

  let payload: TokenPayload | undefined;
  try {
    const ticket = await client.verifyIdToken({ idToken, audience: clientId });
    payload = ticket.getPayload();
  } catch (err) {
    const reason = classifyGoogleError(err);
    const fields = { event: 'google_sign_in', outcome: 'rejected_invalid', reason };
    if (reason === 'audience_mismatch') {
      // Frontend and backend client IDs differ.
      logger.error(fields, 'Google sign-in rejected');
    } else {
      logger.warn(fields, 'Google sign-in rejected');
    }
    throw new UnauthorizedError(GOOGLE_FAILED_MESSAGE);
  }

  if (!payload?.sub || !payload.email) {
    logger.warn(
      { event: 'google_sign_in', outcome: 'rejected_invalid', reason: 'missing_claims' },
      'Google sign-in rejected',
    );
    throw new UnauthorizedError(GOOGLE_FAILED_MESSAGE);
  }

  const googleId = payload.sub;

  // sub is the identity. A Google-side email change is ignored and users.email is not rewritten.
  const [byGoogleId] = await db.select().from(users).where(eq(users.googleId, googleId)).limit(1);
  if (byGoogleId) {
    return { ...(await issueAuthResult(byGoogleId)), isNewUser: false };
  }

  // Checked after the sub lookup on purpose: a returning user is identified by sub, not email.
  if (payload.email_verified !== true) {
    logger.info(
      { event: 'google_sign_in', outcome: 'rejected_unverified' },
      'Google sign-in rejected',
    );
    throw new UnauthorizedError("This Google account's email address isn't verified.");
  }

  const parsedEmail = emailSchema.safeParse(payload.email);
  if (!parsedEmail.success) {
    logger.warn(
      { event: 'google_sign_in', outcome: 'rejected_email_unusable' },
      'Google sign-in rejected',
    );
    throw new UnauthorizedError(GOOGLE_EMAIL_UNUSABLE_MESSAGE);
  }
  const email = parsedEmail.data;

  const byEmail = await findUserByEmail(email);
  if (byEmail) {
    logger.info(
      { event: 'google_sign_in', outcome: 'rejected_collision', userId: byEmail.id },
      'Google sign-in rejected',
    );
    throw new ConflictError(GOOGLE_COLLISION_MESSAGE);
  }

  let created: UserRow | undefined;
  try {
    [created] = await db
      .insert(users)
      .values({
        email,
        passwordHash: null,
        displayName:
          truncateDisplayName(payload.name?.trim() || email) || truncateDisplayName(email),
        avatarUrl: payload.picture && !C0_CONTROL.test(payload.picture) ? payload.picture : null,
        googleId,
        emailVerified: true,
      })
      .returning();
  } catch (err) {
    if (isUniqueViolation(err)) {
      // Lost a race. Re-select by google_id only: a row for this sub is this identity. Anything
      // else (an email-only conflict) is a collision and never signs in.
      const [raced] = await db.select().from(users).where(eq(users.googleId, googleId)).limit(1);
      if (raced) {
        return { ...(await issueAuthResult(raced)), isNewUser: false };
      }
      logger.info(
        { event: 'google_sign_in', outcome: 'rejected_collision' },
        'Google sign-in rejected',
      );
      throw new ConflictError(GOOGLE_COLLISION_MESSAGE);
    }
    if (isCheckViolation(err)) {
      // The email passed zod but the database refused it (e.g. a normalization CHECK).
      logger.error(
        { event: 'google_sign_in', outcome: 'rejected_email_check' },
        'Google email failed a database check',
      );
      throw new UnauthorizedError(GOOGLE_EMAIL_UNUSABLE_MESSAGE);
    }
    throw err;
  }

  if (!created) {
    throw new Error('Failed to create user');
  }

  logger.info(
    { event: 'google_sign_in', outcome: 'created', userId: created.id },
    'Google account created',
  );
  return { ...(await issueAuthResult(created)), isNewUser: true };
}

export async function requestPasswordReset(email: string): Promise<void> {
  const user = await findUserByEmail(email);
  if (!user) {
    randomBytes(32).toString('hex');
    hashToken('dummy');
    return;
  }

  const rawToken = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);

  await db.insert(passwordResetTokens).values({
    userId: user.id,
    tokenHash: hashToken(rawToken),
    expiresAt,
  });

  // Local-dev only: DEV_LOG_RESET_LINKS is refused at boot in production and on any SSM host, so
  // the raw reset token can never reach a deployed environment's logs.
  if (config.devOnly.logResetLinks && config.frontendUrl) {
    const url = new URL('/reset-password', config.frontendUrl);
    url.searchParams.set('token', rawToken);
    logger.info({ resetUrl: url.toString() }, 'Password reset link (DEV_LOG_RESET_LINKS)');
  }
}

/**
 * The token is consumed by one conditional UPDATE, so under READ COMMITTED the loser of two
 * concurrent redeems waits for the winner's commit, re-checks `used_at IS NULL` against the new row
 * version and matches nothing. The consume, password write and session revoke commit together: a
 * failure after the consume rolls the consume back, so the token is not burned without a reset.
 * Every non-match (unknown, used, expired) throws the same error.
 */
export async function resetPassword(token: string, newPassword: string): Promise<void> {
  const tokenHash = hashToken(token);

  try {
    await redeemResetToken(tokenHash, newPassword);
  } catch (err) {
    // Two different links for one user redeemed together can each wait on the other's sibling
    // row; Postgres aborts one with 40P01. Both links end up used and one password is written, so
    // the victim is told what any losing redeem is told. Logged, because a lock-order regression
    // would look exactly like this, with a link that still works.
    if (isDeadlockDetected(err)) {
      logger.error({ event: 'password_reset', outcome: 'deadlock' }, 'Password reset deadlocked');
      throw new ValidationError('Invalid or expired reset token');
    }
    throw err;
  }
}

async function redeemResetToken(tokenHash: string, newPassword: string): Promise<void> {
  await db.transaction(async (tx) => {
    // App clock, not SQL now(): expiresAt is app-clock too.
    const now = new Date();

    const [consumed] = await tx
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(passwordResetTokens.tokenHash, tokenHash),
          isNull(passwordResetTokens.usedAt),
          gt(passwordResetTokens.expiresAt, now),
        ),
      )
      .returning({ userId: passwordResetTokens.userId });

    if (!consumed) {
      throw new ValidationError('Invalid or expired reset token');
    }

    // Older links for the same user would otherwise stay redeemable for up to an hour.
    await tx
      .update(passwordResetTokens)
      .set({ usedAt: now })
      .where(
        and(eq(passwordResetTokens.userId, consumed.userId), isNull(passwordResetTokens.usedAt)),
      );

    const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);

    await tx
      .update(users)
      .set({ passwordHash, updatedAt: now })
      .where(eq(users.id, consumed.userId));

    await revokeAllUserTokens(consumed.userId, 'PASSWORD_RESET', tx);
  });
}
