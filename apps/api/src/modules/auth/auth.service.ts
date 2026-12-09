import { randomBytes, createHash } from 'node:crypto';
import bcrypt from 'bcrypt';
import jwt, { type SignOptions } from 'jsonwebtoken';
import { OAuth2Client, type TokenPayload } from 'google-auth-library';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { UserRole } from '@the-drop/types';
import { config } from '../../config/index';
import { db, type Database } from '../../db/client';
import type { DbTx } from '../../dedup/types';
import { users } from '../../db/schema/users';
import { refreshTokens, passwordResetTokens, type RefreshRevokeReason } from '../../db/schema/auth';
import { logger } from '../../utils/logger';
import {
  isCheckViolation,
  isDeadlockDetected,
  isUniqueViolation,
  pgErrorCode,
} from '../../utils/pg-error';
import { emailSchema } from './auth.validation';
import {
  NO_DEVICE_CHANGE,
  issueDeviceCookie,
  planDeviceCookies,
  resignDeviceCookie,
  verifyPresented,
  type DeviceCookieChange,
  type PresentedDeviceCookies,
} from './device-cookie';
import { accountKey, deviceKey, throttleMessage } from './login-throttle';
import {
  claimBucket,
  readRejection,
  refundAccount,
  spendDeviceTrustGrant,
} from './login-throttle-store';
import { acquireUserSessionLock } from './session-lock';
import {
  ConflictError,
  LoginThrottledError,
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

export function hashToken(rawToken: string): string {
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
type Executor = Database | DbTx;

/**
 * `executor` has no default on purpose: every caller already holds the session lock S in a
 * transaction, and a default of `db` would query on a second connection (see session-lock.ts, (d)).
 * Only rotation passes `familyId`; anything else starts a new family through the column default.
 */
export async function createRefreshToken(
  userId: string,
  executor: Executor,
  familyId?: string,
): Promise<{ rawToken: string; expiresAt: Date }> {
  const rawToken = randomBytes(64).toString('hex');
  const expiresAt = new Date(Date.now() + config.jwt.refreshDays * 24 * 60 * 60 * 1000);

  await executor.insert(refreshTokens).values({
    userId,
    tokenHash: hashToken(rawToken),
    familyId,
    expiresAt,
  });

  return { rawToken, expiresAt };
}

/**
 * Skips rows that are already revoked, so a later call can't overwrite the original revoked_at /
 * revoked_reason (the reuse grace reads them). Takes the session lock first. Given `db` it opens its
 * own transaction; given a transaction, that transaction must already hold S or hold no lock yet.
 * `executor` is required for the same reason as in createRefreshToken.
 */
export async function revokeAllUserTokens(
  userId: string,
  reason: RefreshRevokeReason,
  executor: Executor,
): Promise<void> {
  const revoke = async (tx: DbTx) => {
    await acquireUserSessionLock(tx, userId);
    await tx
      .update(refreshTokens)
      .set({ revokedAt: new Date(), revokedReason: reason })
      .where(and(eq(refreshTokens.userId, userId), isNull(refreshTokens.revokedAt)));
  };

  if (executor === db) {
    await db.transaction(revoke);
  } else {
    await revoke(executor as DbTx);
  }
}

/** The credential this request just verified. Session issue is refused if it has changed since. */
type CredentialGuard = { passwordHash: string } | { googleId: string };

/**
 * Issues a session under the user's session lock. bcrypt (or Google's token check) ran before this,
 * outside any transaction. A password reset that committed in the meantime has changed the hash, so
 * the re-read under S rejects this login instead of letting it keep a session through the reset.
 */
async function issueAuthResult(user: UserRow, guard: CredentialGuard): Promise<AuthResult> {
  const issued = await db.transaction(async (tx) => {
    await acquireUserSessionLock(tx, user.id);
    const [fresh] = await tx.select().from(users).where(eq(users.id, user.id)).limit(1);
    const unchanged =
      fresh !== undefined &&
      ('passwordHash' in guard
        ? fresh.passwordHash === guard.passwordHash
        : fresh.googleId === guard.googleId);
    if (!fresh || !unchanged) {
      return undefined;
    }
    const { rawToken } = await createRefreshToken(fresh.id, tx);
    return { fresh, rawToken };
  });

  if (!issued) {
    const google = 'googleId' in guard;
    // The signature of a login racing a password reset, so warn rather than info.
    logger.warn(
      {
        event: google ? 'google_sign_in' : 'login',
        outcome: 'credential_changed',
        userId: user.id,
      },
      'Credential changed before the session was issued',
    );
    throw new UnauthorizedError(google ? GOOGLE_FAILED_MESSAGE : 'Invalid email or password');
  }

  const { fresh, rawToken } = issued;
  return {
    user: toAuthUser(fresh),
    accessToken: signAccessToken({ sub: fresh.id, email: fresh.email, role: fresh.role }),
    refreshToken: rawToken,
  };
}

async function findUserByEmail(email: string): Promise<UserRow | undefined> {
  const [user] = await db.select().from(users).where(eq(users.email, email)).limit(1);
  return user;
}

/** Longest a step after a commit may hold up the response (see afterCommit). */
const AFTER_COMMIT_LIMIT_MS = 2000;

/**
 * Runs a throttle statement that follows a commit (the login refund, the /refresh grant) with a time
 * limit. The browser's refresh client gives up after 10 s, and a rotated refresh cookie it never
 * received makes the next replay look like token reuse, which revokes every session. So a slow
 * database costs a missing cookie or a missed refund, never a late response. Rejects on timeout.
 */
function afterCommit<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error('after-commit step timed out')),
      AFTER_COMMIT_LIMIT_MS,
    );
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/**
 * The device cookie for a password the request just proved (login, register, reset), minted in
 * memory after the commit. It must never turn a committed success into an error, so a failure (for
 * example a stored email that emailSchema would no longer accept) logs and sets no cookie.
 */
export function mintDeviceCookie(
  presented: PresentedDeviceCookies,
  email: string,
  passwordHash: string,
): DeviceCookieChange {
  try {
    return planDeviceCookies(presented, email, issueDeviceCookie(email, passwordHash, new Date()));
  } catch {
    logger.warn({ event: 'device_trust', outcome: 'failed' }, 'Device cookie not issued');
    return NO_DEVICE_CHANGE;
  }
}

/**
 * The /refresh device-trust step, for a rotation that committed. Never throws. A valid cookie is
 * re-signed under the same nonce (not a new bucket, not a grant). Otherwise one grant of the mint
 * budget is spent, and a cookie with a fresh nonce comes only if it was granted. A user with no
 * password gets nothing.
 */
async function refreshDeviceTrust(
  user: UserRow,
  presented: PresentedDeviceCookies,
): Promise<DeviceCookieChange> {
  const passwordHash = user.passwordHash;
  if (!passwordHash) return NO_DEVICE_CHANGE;
  try {
    const now = new Date();
    const trusted = verifyPresented(presented, user.email, passwordHash, now);
    if (trusted) {
      const signed = resignDeviceCookie(trusted.nonce, user.email, passwordHash, now);
      logger.info({ event: 'device_trust', outcome: 'resigned' }, 'Device cookie re-signed');
      return planDeviceCookies(presented, user.email, signed);
    }
    if (!(await afterCommit(spendDeviceTrustGrant(user.id)))) {
      logger.info(
        { event: 'device_trust', outcome: 'grant_refused' },
        'Device trust grant refused',
      );
      return NO_DEVICE_CHANGE;
    }
    const issued = issueDeviceCookie(user.email, passwordHash, now);
    logger.info({ event: 'device_trust', outcome: 'minted' }, 'Device cookie minted');
    return planDeviceCookies(presented, user.email, issued);
  } catch {
    logger.warn({ event: 'device_trust', outcome: 'failed' }, 'Device cookie not issued');
    return NO_DEVICE_CHANGE;
  }
}

export interface RegisterInput {
  email: string;
  password: string;
  displayName: string;
}

export async function registerUser(
  data: RegisterInput,
  presented: PresentedDeviceCookies = {},
): Promise<AuthResult & { device: DeviceCookieChange }> {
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

  const result = await issueAuthResult(user, { passwordHash });
  return {
    ...result,
    device: mintDeviceCookie(presented, result.user.email, passwordHash),
  };
}

export interface LoginInput {
  email: string;
  password: string;
}

/** The bucket a login attempt was counted against, and the key to refund. */
interface Claimed {
  bucket: 'device' | 'account';
  key: string;
}

/**
 * A loggable class for an error that has no SQLSTATE (ECONNREFUSED, a dropped connection). drizzle
 * wraps every driver error in a DrizzleQueryError (name "Error", no code), so this walks the cause
 * chain, bounded and cycle-safe like pgErrorCode: the first Node system code (a short upper-case
 * string) wins, else the innermost error's name. Never the message or any other field.
 */
export function safeErrorClass(err: unknown): string | undefined {
  const seen = new Set<unknown>();
  let current: unknown = err;
  let name: string | undefined;
  for (let depth = 0; depth < 5; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) break;
    seen.add(current);
    const fields = current as { code?: unknown; name?: unknown; cause?: unknown };
    if (typeof fields.code === 'string' && /^[A-Z][A-Z0-9_]{1,24}$/.test(fields.code)) {
      return fields.code;
    }
    if (typeof fields.name === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(fields.name)) {
      name = fields.name;
    }
    current = fields.cause;
  }
  return name;
}

const keyTag = (key: string) => key.slice(0, 12);

function throttled(claimed: Claimed['bucket'], key: string, retryAfterSeconds: number) {
  logger.info(
    {
      event: 'login_throttle',
      outcome: 'throttled',
      bucket: claimed,
      keyTag: keyTag(key),
      retryAfterS: retryAfterSeconds,
    },
    'Login throttled',
  );
  return new LoginThrottledError(
    throttleMessage(retryAfterSeconds),
    retryAfterSeconds,
    config.supportContact,
  );
}

/**
 * Counts this attempt before bcrypt runs. A valid device cookie for this email and password hash
 * claims its own bucket, and a rejected claim there is a 429 with no fallback to the account bucket
 * (a cookie never buys two budgets), unless that device bucket is locked for good: then the cookie
 * is ignored. Everything else claims the account bucket. Throws LoginThrottledError, or whatever
 * the store throws; the caller maps the latter to a 503.
 */
async function claimForLogin(
  email: string,
  passwordHash: string | null,
  presented: PresentedDeviceCookies,
): Promise<Claimed> {
  const trusted = passwordHash ? verifyPresented(presented, email, passwordHash, new Date()) : null;
  if (trusted) {
    const key = deviceKey(trusted.nonce, trusted.kid);
    if ((await claimBucket(key, true)) !== null) return { bucket: 'device', key };
    const rejection = await readRejection(key);
    if (!rejection.locked) throw throttled('device', key, rejection.retryAfterSeconds);
    logger.warn({ event: 'login_throttle', outcome: 'device_locked' }, 'Device bucket locked');
  }
  const key = accountKey(email);
  if ((await claimBucket(key, false)) === null) {
    throw throttled('account', key, (await readRejection(key)).retryAfterSeconds);
  }
  return { bucket: 'account', key };
}

/**
 * Order: the user read, the throttle claim (a single statement on the pool, before bcrypt, so no row
 * lock is held across it), bcrypt, the session issue (S), and only after it commits the refund and
 * the device cookie. A claim error is a 503 and bcrypt never runs. Throttle statements never run
 * inside the S transaction (session-lock.ts (d), login-throttle-store.ts T2).
 */
export async function loginUser(
  data: LoginInput,
  presented: PresentedDeviceCookies = {},
): Promise<AuthResult & { device: DeviceCookieChange }> {
  const user = await findUserByEmail(data.email);
  const passwordHash = user?.passwordHash ?? null;

  let claimed: Claimed;
  try {
    claimed = await claimForLogin(data.email, passwordHash, presented);
  } catch (err) {
    if (err instanceof LoginThrottledError) throw err;
    // A code or a class only: a driver error's message and parameters can carry the email.
    logger.error(
      {
        event: 'login_throttle',
        outcome: 'store_error',
        code: pgErrorCode(err),
        errorClass: safeErrorClass(err),
      },
      'Login throttle store failed',
    );
    throw new ServiceUnavailableError();
  }

  const failed = () => {
    logger.info({ event: 'login', outcome: 'failed', bucket: claimed.bucket }, 'Login failed');
    return new UnauthorizedError('Invalid email or password');
  };

  if (!user || !passwordHash) {
    // Run a bcrypt compare against a dummy hash so this branch takes the
    // same time as a real password mismatch (timing-safe against account
    // enumeration).
    await bcrypt.compare(data.password, DUMMY_HASH);
    throw failed();
  }

  const valid = await bcrypt.compare(data.password, passwordHash);
  if (!valid) {
    throw failed();
  }

  // Its 401 (credential_changed) and 503 propagate: no refund and no cookie for a login that
  // didn't get a session.
  const result = await issueAuthResult(user, { passwordHash });

  if (claimed.bucket === 'account') {
    // The attempt was counted up front; a correct password gives it back. The key claimed above, not
    // one recomputed from the row, and only after the commit.
    try {
      await afterCommit(refundAccount(claimed.key));
    } catch {
      logger.warn({ event: 'login_throttle', outcome: 'refund_failed' }, 'Throttle refund failed');
    }
  }

  return { ...result, device: mintDeviceCookie(presented, result.user.email, passwordHash) };
}

type RotationOutcome =
  | { kind: 'rotated'; user: UserRow; rawToken: string }
  | { kind: 'invalid' }
  | { kind: 'expired' }
  | { kind: 'superseded' }
  | { kind: 'ended'; userId: string }
  | { kind: 'reuse'; userId: string };

export type ReplayOutcome = 'reuse' | 'ended' | 'withinGrace';

// Only a ROTATED token can have been replaced by a live successor, so only it gets the grace window.
// Every other reason marks the live head of its family, which has no descendants to protect.
const REPLAY_KIND: Record<RefreshRevokeReason, 'graceable' | 'ended'> = {
  ROTATED: 'graceable',
  LOGOUT: 'ended',
  PASSWORD_RESET: 'ended',
  REUSE_DETECTED: 'ended',
};

/**
 * Classifies a replay of an already-revoked token. `withinGrace` means ROTATED, no older than the
 * grace, with grace > 0; rotation then decides between superseded and ended by whether the family is
 * still live. A legacy NULL reason (pre-0008) counts as reuse, as does a ROTATED token past the grace.
 */
export function classifyRevokedReplay(
  row: { revokedAt: Date; revokedReason: RefreshRevokeReason | null },
  now: Date,
  graceMs: number,
): ReplayOutcome {
  if (row.revokedReason === null) return 'reuse';
  if (REPLAY_KIND[row.revokedReason] === 'ended') return 'ended';
  const withinGrace = graceMs > 0 && now.getTime() - row.revokedAt.getTime() <= graceMs;
  return withinGrace ? 'withinGrace' : 'reuse';
}

/**
 * Rotation takes the user's session lock before it touches the row, so it serializes with logout,
 * revoke-all and session issue (session-lock.ts). Under S it is one conditional UPDATE: the loser of
 * two concurrent rotations waits for the winner's commit, re-checks `revoked_at IS NULL` against the
 * new row version and matches nothing, so exactly one caller wins. The successor inherits the
 * family. The transaction returns an outcome instead of throwing: an error thrown inside it would
 * roll back the revoke-all that reuse detection does there.
 */
export async function rotateRefreshToken(
  rawOldToken: string,
  presented: PresentedDeviceCookies = {},
): Promise<AuthResult & { device: DeviceCookieChange }> {
  const tokenHash = hashToken(rawOldToken);

  const outcome = await db.transaction(async (tx): Promise<RotationOutcome> => {
    // A plain read, which may precede S: it only says whose lock to take.
    const [presented] = await tx
      .select({ userId: refreshTokens.userId })
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1);
    if (!presented) {
      return { kind: 'invalid' };
    }

    await acquireUserSessionLock(tx, presented.userId);

    // App clock, not SQL now(): expiresAt is app-clock too. Read after the lock wait.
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
      .returning({ userId: refreshTokens.userId, familyId: refreshTokens.familyId });

    if (won) {
      // Re-read the user so the new access token carries the CURRENT database role.
      const [user] = await tx.select().from(users).where(eq(users.id, won.userId)).limit(1);
      if (!user) {
        return { kind: 'invalid' };
      }
      const { rawToken } = await createRefreshToken(user.id, tx, won.familyId);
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

    const replay = classifyRevokedReplay(
      { revokedAt: tokenRow.revokedAt, revokedReason: tokenRow.revokedReason },
      now,
      config.jwt.refreshReuseGraceSeconds * 1000,
    );
    if (replay === 'reuse') {
      // Compromise: kill every session of this user, inside this transaction (which already holds S),
      // so a failed revoke surfaces as an error instead of a 401 that leaves the sessions alive.
      // Logged first, so the alarm survives a revoke that rolls back.
      logger.warn({ userId: tokenRow.userId }, 'Refresh token reuse detected');
      await revokeAllUserTokens(tokenRow.userId, 'REUSE_DETECTED', tx);
      return { kind: 'reuse', userId: tokenRow.userId };
    }
    if (replay === 'ended') {
      return { kind: 'ended', userId: tokenRow.userId };
    }

    const [live] = await tx
      .select({ id: refreshTokens.id })
      .from(refreshTokens)
      .where(
        and(
          eq(refreshTokens.familyId, tokenRow.familyId),
          isNull(refreshTokens.revokedAt),
          gt(refreshTokens.expiresAt, now),
        ),
      )
      .limit(1);
    return live ? { kind: 'superseded' } : { kind: 'ended', userId: tokenRow.userId };
  });

  switch (outcome.kind) {
    case 'rotated': {
      // After the commit, outside any transaction, from the user row read under S.
      const device = await refreshDeviceTrust(outcome.user, presented);
      return {
        user: toAuthUser(outcome.user),
        accessToken: signAccessToken({
          sub: outcome.user.id,
          email: outcome.user.email,
          role: outcome.user.role,
        }),
        refreshToken: outcome.rawToken,
        device,
      };
    }
    case 'expired':
      throw new UnauthorizedError('Refresh token expired');
    case 'superseded':
      logger.info({ event: 'refresh', outcome: 'superseded' }, 'Refresh token already rotated');
      throw new UnauthorizedError('Refresh token already rotated', { reason: 'ROTATED_RECENTLY' });
    case 'ended':
      logger.info(
        { event: 'refresh', outcome: 'ended', userId: outcome.userId },
        'Refresh refused: session ended',
      );
      throw new UnauthorizedError('Session ended');
    case 'reuse':
      // The sessions were revoked in the transaction; the 401 is returned only once that committed.
      throw new UnauthorizedError('Invalid refresh token');
    case 'invalid':
      throw new UnauthorizedError('Invalid refresh token');
  }
}

export type LogoutOutcome = 'revoked' | 'reuse' | 'unknown' | 'foreign';

/**
 * Ends the whole session family of the presented refresh token. `foreign` (a token that belongs to
 * another user than the authenticated caller) takes no lock and writes nothing. The same replay rule
 * as rotation applies to an already-revoked token: reuse revokes every session of the user, inside
 * this transaction. A ROTATED token inside the grace window, or any other reason, just ends the family.
 */
export async function logoutSession(rawToken: string, userId: string): Promise<LogoutOutcome> {
  const tokenHash = hashToken(rawToken);

  return db.transaction(async (tx): Promise<LogoutOutcome> => {
    // A plain read, which may precede S.
    const [presented] = await tx
      .select({ userId: refreshTokens.userId, familyId: refreshTokens.familyId })
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1);
    if (!presented) {
      return 'unknown';
    }
    if (presented.userId !== userId) {
      logger.info(
        { event: 'logout', outcome: 'foreign', userId, tokenUserId: presented.userId },
        'Logout presented a refresh token of another user',
      );
      return 'foreign';
    }

    await acquireUserSessionLock(tx, userId);

    const [row] = await tx
      .select({ revokedAt: refreshTokens.revokedAt, revokedReason: refreshTokens.revokedReason })
      .from(refreshTokens)
      .where(eq(refreshTokens.tokenHash, tokenHash))
      .limit(1);
    if (!row) {
      return 'unknown';
    }

    if (
      row.revokedAt &&
      classifyRevokedReplay(
        { revokedAt: row.revokedAt, revokedReason: row.revokedReason },
        new Date(),
        config.jwt.refreshReuseGraceSeconds * 1000,
      ) === 'reuse'
    ) {
      logger.warn({ userId }, 'Refresh token reuse detected');
      await revokeAllUserTokens(userId, 'REUSE_DETECTED', tx);
      return 'reuse';
    }

    await tx
      .update(refreshTokens)
      .set({ revokedAt: new Date(), revokedReason: 'LOGOUT' })
      .where(
        and(
          eq(refreshTokens.familyId, presented.familyId),
          eq(refreshTokens.userId, userId),
          isNull(refreshTokens.revokedAt),
        ),
      );
    return 'revoked';
  });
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
    return { ...(await issueAuthResult(byGoogleId, { googleId })), isNewUser: false };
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
        return { ...(await issueAuthResult(raced, { googleId })), isNewUser: false };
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
  return { ...(await issueAuthResult(created, { googleId })), isNewUser: true };
}

/** The reset link. The token is in the fragment: never sent to a server, a CDN log or a Referer. */
export function resetLinkFor(frontendUrl: string, rawToken: string): string {
  const url = new URL('/reset-password', frontendUrl);
  url.hash = `token=${rawToken}`;
  return url.toString();
}

/**
 * Must only run detached (utils/detached.ts, from the controller): how long it takes depends on
 * whether the account exists, so awaiting it before the response would be an account-existence
 * timing oracle. An account with a google_id gets no reset token (V1.9): it signs in with Google.
 * Every outcome logs without the submitted email.
 */
export async function requestPasswordReset(email: string): Promise<void> {
  const user = await findUserByEmail(email);
  if (!user) {
    logger.info(
      { event: 'password_reset_request', outcome: 'no_account' },
      'Password reset requested: no account',
    );
    return;
  }

  if (user.googleId !== null) {
    logger.info(
      { event: 'password_reset_request', outcome: 'google_account', userId: user.id },
      'Password reset requested: Google account',
    );
    // Local-dev only, like the link below. When email ships, this branch sends "use Continue with Google".
    if (config.devOnly.logResetLinks) {
      logger.info(
        { resetNotice: 'google_account', userId: user.id },
        'Password reset not issued: Google account (DEV_LOG_RESET_LINKS)',
      );
    }
    return;
  }

  const rawToken = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS);

  await db.insert(passwordResetTokens).values({
    userId: user.id,
    tokenHash: hashToken(rawToken),
    expiresAt,
  });

  logger.info(
    { event: 'password_reset_request', outcome: 'issued', userId: user.id },
    'Password reset requested',
  );

  // Local-dev only: DEV_LOG_RESET_LINKS is refused at boot in production and on any SSM host, so
  // the raw reset token can never reach a deployed environment's logs. When email ships, the
  // send goes here.
  if (config.devOnly.logResetLinks && config.frontendUrl) {
    logger.info(
      { resetUrl: resetLinkFor(config.frontendUrl, rawToken) },
      'Password reset link (DEV_LOG_RESET_LINKS)',
    );
  }
}

/**
 * Order: a plain read of the token (fail fast), bcrypt outside any transaction, then one transaction
 * that takes the user's session lock first (session-lock.ts). The consume is one conditional UPDATE,
 * so the loser of two concurrent redeems waits for the winner's commit, re-checks `used_at IS NULL`
 * against the new row version and matches nothing. The consume, password write and session revoke
 * commit together: a failure after the consume rolls the consume back, so the token is not burned
 * without a reset. Every non-match (unknown, used, expired) throws the same error. So does a token
 * whose account has a google_id (V1.9): that token is consumed along with the account's other unused
 * tokens (the transaction commits through an outcome return, it is not rolled back), no password is
 * written and no session is revoked.
 */
export async function resetPassword(
  token: string,
  newPassword: string,
  presented: PresentedDeviceCookies = {},
): Promise<{ device: DeviceCookieChange }> {
  const tokenHash = hashToken(token);
  const invalid = () => new ValidationError('Invalid or expired reset token');

  const [redeemable] = await db
    .select({ userId: passwordResetTokens.userId })
    .from(passwordResetTokens)
    .where(
      and(
        eq(passwordResetTokens.tokenHash, tokenHash),
        isNull(passwordResetTokens.usedAt),
        gt(passwordResetTokens.expiresAt, new Date()),
      ),
    )
    .limit(1);
  if (!redeemable) {
    throw invalid();
  }
  const { userId } = redeemable;

  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);

  let outcome: { kind: 'reset'; email: string } | 'refused_google';
  try {
    outcome = await db.transaction(async (tx) => {
      await acquireUserSessionLock(tx, userId);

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
        throw invalid();
      }
      // The plain read chose which lock to take; a different user here would mean S guards the wrong account.
      if (consumed.userId !== userId) {
        throw new Error('Reset token user changed between the read and the consume');
      }

      // Older links for the same user would otherwise stay redeemable for up to an hour.
      await tx
        .update(passwordResetTokens)
        .set({ usedAt: now })
        .where(and(eq(passwordResetTokens.userId, userId), isNull(passwordResetTokens.usedAt)));

      // V1.9: the Google check is the write's own predicate, so it runs under S and sees any google_id
      // committed before it. A refusal returns (it does not throw), so the consume and the sibling
      // burn commit: a refused token is dead for good. No session is revoked on a refusal.
      const [written] = await tx
        .update(users)
        .set({ passwordHash, updatedAt: now })
        .where(and(eq(users.id, userId), isNull(users.googleId)))
        .returning({ id: users.id, email: users.email });
      if (!written) {
        return 'refused_google' as const;
      }

      await revokeAllUserTokens(userId, 'PASSWORD_RESET', tx);
      return { kind: 'reset' as const, email: written.email };
    });
  } catch (err) {
    // Under S two redeems for one user serialize, so this can only be a lock-order regression:
    // the transaction has rolled back, and "invalid or expired" isn't even accurate. It still maps
    // to a 400 (never a 500, never a partial reset), but the log is the only trace of it.
    if (isDeadlockDetected(err)) {
      logger.error(
        { event: 'password_reset', outcome: 'deadlock', userId },
        'Password reset deadlocked',
      );
      throw invalid();
    }
    throw err;
  }

  if (outcome === 'refused_google') {
    logger.warn(
      { event: 'password_reset', outcome: 'refused_google', userId },
      'Password reset refused: Google account',
    );
    throw invalid();
  }
  // Only a completed reset proves the new password: the cookie binds to it and replaces this
  // browser's cookie for the account, and every older cookie dies through the hash binding.
  return { device: mintDeviceCookie(presented, outcome.email, passwordHash) };
}
