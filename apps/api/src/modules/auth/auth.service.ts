import { randomBytes, createHash } from 'node:crypto';
import bcrypt from 'bcrypt';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { OAuth2Client } from 'google-auth-library';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { UserRole } from '@the-drop/types';
import { config } from '../../config/index';
import { db, type Database } from '../../db/client';
import { users } from '../../db/schema/users';
import { refreshTokens, passwordResetTokens, type RefreshRevokeReason } from '../../db/schema/auth';
import { logger } from '../../utils/logger';
import {
  ConflictError,
  NotImplementedError,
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
): Promise<void> {
  await db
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

export async function loginOrRegisterWithGoogle(idToken: string): Promise<GoogleAuthResult> {
  const clientId = config.google.clientId;
  if (!clientId) {
    throw new NotImplementedError('Google sign-in is not configured on this server');
  }

  const client = new OAuth2Client(clientId);
  const ticket = await client.verifyIdToken({ idToken, audience: clientId });
  const payload = ticket.getPayload();

  if (!payload?.sub || !payload.email) {
    throw new UnauthorizedError('Invalid Google ID token');
  }

  const googleId = payload.sub;
  const email = payload.email;
  const displayName = payload.name ?? email;
  const avatarUrl = payload.picture ?? null;

  const [byGoogleId] = await db.select().from(users).where(eq(users.googleId, googleId)).limit(1);

  if (byGoogleId) {
    return { ...(await issueAuthResult(byGoogleId)), isNewUser: false };
  }

  const byEmail = await findUserByEmail(email);

  if (byEmail) {
    // Existing account (password and/or a stale Google link) matched by
    // email: link this Google ID without touching anything else.
    if (!byEmail.googleId) {
      const [linked] = await db
        .update(users)
        .set({ googleId, emailVerified: true, updatedAt: new Date() })
        .where(eq(users.id, byEmail.id))
        .returning();

      if (!linked) {
        throw new Error('Failed to link Google account');
      }

      return { ...(await issueAuthResult(linked)), isNewUser: false };
    }

    return { ...(await issueAuthResult(byEmail)), isNewUser: false };
  }

  const [created] = await db
    .insert(users)
    .values({
      email,
      passwordHash: null,
      displayName,
      avatarUrl,
      googleId,
      emailVerified: true,
    })
    .returning();

  if (!created) {
    throw new Error('Failed to create user');
  }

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

  if (config.env !== 'production') {
    logger.info(
      { resetUrl: `http://localhost:3000/reset-password?token=${rawToken}` },
      'Password reset requested',
    );
  }
}

export async function resetPassword(token: string, newPassword: string): Promise<void> {
  const tokenHash = hashToken(token);

  const [tokenRow] = await db
    .select()
    .from(passwordResetTokens)
    .where(eq(passwordResetTokens.tokenHash, tokenHash))
    .limit(1);

  if (!tokenRow || tokenRow.usedAt || tokenRow.expiresAt.getTime() < Date.now()) {
    throw new ValidationError('Invalid or expired reset token');
  }

  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);

  await db
    .update(users)
    .set({ passwordHash, updatedAt: new Date() })
    .where(eq(users.id, tokenRow.userId));

  await db
    .update(passwordResetTokens)
    .set({ usedAt: new Date() })
    .where(eq(passwordResetTokens.id, tokenRow.id));

  await revokeAllUserTokens(tokenRow.userId, 'PASSWORD_RESET');
}
