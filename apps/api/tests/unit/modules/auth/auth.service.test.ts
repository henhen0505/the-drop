import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import jwt from 'jsonwebtoken';

vi.mock('../../../../src/db/client', () => ({
  db: {
    transaction: vi.fn(),
    update: vi.fn(),
    select: vi.fn(),
    insert: vi.fn(),
    delete: vi.fn(),
    execute: vi.fn(),
  },
}));

const googleMock = vi.hoisted(() => ({
  getFederatedSignonCertsAsync: vi.fn(),
  verifyIdToken: vi.fn(),
  constructed: vi.fn(),
}));
vi.mock('google-auth-library', () => ({
  OAuth2Client: class {
    constructor(clientId: string) {
      googleMock.constructed(clientId);
    }
    getFederatedSignonCertsAsync = googleMock.getFederatedSignonCertsAsync;
    verifyIdToken = googleMock.verifyIdToken;
  },
}));
vi.mock('../../../../src/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { config } from '../../../../src/config/index';
import { db } from '../../../../src/db/client';
import { users } from '../../../../src/db/schema/users';
import { refreshTokens, passwordResetTokens } from '../../../../src/db/schema/auth';
import { logger } from '../../../../src/utils/logger';
import {
  loginOrRegisterWithGoogle,
  requestPasswordReset,
  resetPassword,
  revokeAllUserTokens,
  revokeRefreshToken,
  rotateRefreshToken,
  signAccessToken,
  verifyAccessToken,
} from '../../../../src/modules/auth/auth.service';
import {
  ConflictError,
  ValidationError,
  NotImplementedError,
  ServiceUnavailableError,
  UnauthorizedError,
} from '../../../../src/utils/errors';
import {
  createFakeTx,
  fakeChain,
  insertsInto,
  installFakeDb,
  stepArg,
  updatesOf,
  whereOf,
} from '../../../helpers/fake-db';
import type { OpResolver, RecordedOp, RecordedStep } from '../../../helpers/fake-db';

const dialect = new PgDialect();
const USER_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('signAccessToken / verifyAccessToken', () => {
  it('round-trips the payload through a signed JWT', () => {
    const token = signAccessToken({ sub: 'user-1', email: 'a@b.com', role: 'USER' });
    const decoded = verifyAccessToken(token);

    expect(decoded).toEqual({ sub: 'user-1', email: 'a@b.com', role: 'USER' });
  });

  it('rejects a malformed token', () => {
    expect(() => verifyAccessToken('not-a-real-token')).toThrow();
  });

  it('rejects a token signed with a different secret', () => {
    // A syntactically valid JWT (three base64url segments) but signed
    // under a key this service never issued.
    const forged =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.' +
      'eyJzdWIiOiJ4IiwiZW1haWwiOiJ4QHkuY29tIiwicm9sZSI6IlVTRVIifQ.' +
      'invalidsignature';
    expect(() => verifyAccessToken(forged)).toThrow();
  });

  it('rejects an HS384 token signed with the right secret', () => {
    const token = jwt.sign({ sub: 'u1', email: 'a@b.com', role: 'USER' }, config.jwt.secret, {
      algorithm: 'HS384',
      expiresIn: '15m',
    });
    expect(() => verifyAccessToken(token)).toThrow();
  });
});

describe('loginOrRegisterWithGoogle', () => {
  const CLIENT_ID = 'test-client.apps.googleusercontent.com';
  const SUB = 'google-sub-123';
  const TOKEN = 'header.payload.signature-secret-token';
  const googleConfig = config.google as { clientId?: string };
  const originalClientId = googleConfig.clientId;

  function row(overrides: Record<string, unknown> = {}) {
    return {
      id: USER_ID,
      email: 'ada@example.com',
      displayName: 'Ada',
      role: 'USER',
      avatarUrl: null,
      googleId: null,
      passwordHash: null,
      ...overrides,
    };
  }

  function claims(overrides: Record<string, unknown> = {}) {
    return {
      sub: SUB,
      email: 'ada@example.com',
      email_verified: true,
      name: 'Ada',
      picture: 'https://example.com/a.png',
      ...overrides,
    };
  }

  /** Queue: results are consumed in call order (selects, inserts, updates). */
  function run(results: unknown[], resolver?: OpResolver) {
    return installFakeDb(db as never, results, resolver);
  }

  function loggedValues(): string {
    return JSON.stringify([
      vi.mocked(logger.info).mock.calls,
      vi.mocked(logger.warn).mock.calls,
      vi.mocked(logger.error).mock.calls,
    ]);
  }

  function expectNoSession(ops: RecordedOp[]) {
    expect(insertsInto(ops, refreshTokens)).toHaveLength(0);
    expect(ops.filter((op) => op.root === 'update')).toHaveLength(0);
  }

  beforeEach(() => {
    googleConfig.clientId = CLIENT_ID;
    googleMock.getFederatedSignonCertsAsync.mockResolvedValue({});
    googleMock.verifyIdToken.mockResolvedValue({ getPayload: () => claims() });
  });

  afterEach(() => {
    googleConfig.clientId = originalClientId;
    vi.resetAllMocks();
  });

  it('throws NotImplementedError when GOOGLE_CLIENT_ID is not configured', async () => {
    googleConfig.clientId = undefined;
    await expect(loginOrRegisterWithGoogle('some-id-token')).rejects.toThrow(NotImplementedError);
  });

  it('503s when the Google signing keys cannot be fetched, logging only the outcome', async () => {
    googleMock.getFederatedSignonCertsAsync.mockRejectedValue(
      new Error(`connect failed for ${TOKEN}`),
    );
    const { ops } = run([]);

    const err = await loginOrRegisterWithGoogle(TOKEN).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect((err as ServiceUnavailableError).statusCode).toBe(503);
    expect(logger.error).toHaveBeenCalledWith(
      { event: 'google_sign_in', outcome: 'unavailable' },
      expect.any(String),
    );
    expect(loggedValues()).not.toContain(TOKEN);
    expect(googleMock.verifyIdToken).not.toHaveBeenCalled();
    expect(ops).toHaveLength(0);
  });

  it.each([
    ['Wrong recipient, payload audience != requiredAudience', 'audience_mismatch', 'error'],
    ['Token used too late, 100 > 50: {"sub":"x"}', 'expired', 'warn'],
    ['Invalid token signature: a.b.c', 'signature', 'warn'],
    ['Wrong number of segments in token: a.b', 'malformed', 'warn'],
    ['something the library invented later', 'other', 'warn'],
  ] as const)(
    'turns a verifyIdToken failure (%s) into a 401 and logs only the category',
    async (message, reason, level) => {
      googleMock.verifyIdToken.mockRejectedValue(new Error(`${message} ${TOKEN} ada@example.com`));
      const { ops } = run([]);

      const err = await loginOrRegisterWithGoogle(TOKEN).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(UnauthorizedError);
      expect((err as UnauthorizedError).message).toBe('Google sign-in failed. Please try again.');
      expect(logger[level]).toHaveBeenCalledWith(
        { event: 'google_sign_in', outcome: 'rejected_invalid', reason },
        expect.any(String),
      );
      const logged = loggedValues();
      expect(logged).not.toContain(TOKEN);
      expect(logged).not.toContain('ada@example.com');
      expect(ops).toHaveLength(0);
    },
  );

  it('classifies a non-Error rejection as other and still 401s', async () => {
    googleMock.verifyIdToken.mockRejectedValue(undefined);
    run([]);
    await expect(loginOrRegisterWithGoogle(TOKEN)).rejects.toThrow(UnauthorizedError);
    expect(logger.warn).toHaveBeenCalledWith(
      { event: 'google_sign_in', outcome: 'rejected_invalid', reason: 'other' },
      expect.any(String),
    );
  });

  it.each([
    ['sub', claims({ sub: undefined })],
    ['email', claims({ email: undefined })],
    ['payload', undefined],
  ])('401s when the token has no %s', async (_name, payload) => {
    googleMock.verifyIdToken.mockResolvedValue({ getPayload: () => payload });
    const { ops } = run([]);
    await expect(loginOrRegisterWithGoogle(TOKEN)).rejects.toThrow(UnauthorizedError);
    expect(ops).toHaveLength(0);
  });

  it.each([
    ['the email changed', claims({ email: 'new-address@example.com' })],
    ['email_verified is false', claims({ email_verified: false })],
    ['email_verified is missing', claims({ email_verified: undefined })],
  ])('signs in a returning sub with isNewUser false when %s', async (_name, payload) => {
    googleMock.verifyIdToken.mockResolvedValue({ getPayload: () => payload });
    const { ops } = run([[row({ googleId: SUB })], []]);

    const result = await loginOrRegisterWithGoogle(TOKEN);

    expect(result.isNewUser).toBe(false);
    expect(result.user.id).toBe(USER_ID);
    // Only the sub lookup ran: no email lookup, no user write.
    expect(ops.filter((op) => op.root === 'select')).toHaveLength(1);
    expect(insertsInto(ops, users)).toHaveLength(0);
    expect(ops.filter((op) => op.root === 'update')).toHaveLength(0);
    expect(insertsInto(ops, refreshTokens)).toHaveLength(1);
    expect(whereOf(ops[0], dialect as never).sql).toContain('"google_id"');
  });

  it.each([false, undefined])(
    'rejects a new user whose email_verified is %s with a 401 and no insert',
    async (verified) => {
      googleMock.verifyIdToken.mockResolvedValue({
        getPayload: () => claims({ email_verified: verified }),
      });
      const { ops } = run([[]]);

      const err = await loginOrRegisterWithGoogle(TOKEN).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(UnauthorizedError);
      expect((err as UnauthorizedError).message).toBe(
        "This Google account's email address isn't verified.",
      );
      expect(insertsInto(ops, users)).toHaveLength(0);
      expectNoSession(ops);
      // The email was never looked up either: an unverified claim must not reach the collision path.
      expect(ops.filter((op) => op.root === 'select')).toHaveLength(1);
    },
  );

  it.each([
    ['a password account', row({ passwordHash: 'hash' })],
    ['an account with no google_id and no password', row()],
    ['an account with a different google_id', row({ googleId: 'other-sub' })],
  ])('409s on an email collision with %s: no update, no session', async (_name, existing) => {
    const { ops } = run([[], [existing]]);

    const err = await loginOrRegisterWithGoogle(TOKEN).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).statusCode).toBe(409);
    expect(insertsInto(ops, users)).toHaveLength(0);
    expectNoSession(ops);
    expect(logger.info).toHaveBeenCalledWith(
      { event: 'google_sign_in', outcome: 'rejected_collision', userId: USER_ID },
      expect.any(String),
    );
  });

  it('creates a new user with emailVerified true and isNewUser true', async () => {
    const created = row({ googleId: SUB, avatarUrl: 'https://example.com/a.png' });
    const { ops } = run([[], [], [created], []]);

    const result = await loginOrRegisterWithGoogle(TOKEN);

    expect(result.isNewUser).toBe(true);
    const [insert] = insertsInto(ops, users);
    expect(stepArg(insert!, 'values')).toEqual({
      email: 'ada@example.com',
      passwordHash: null,
      displayName: 'Ada',
      avatarUrl: 'https://example.com/a.png',
      googleId: SUB,
      emailVerified: true,
    });
    expect(insertsInto(ops, refreshTokens)).toHaveLength(1);
    expect(logger.info).toHaveBeenCalledWith(
      { event: 'google_sign_in', outcome: 'created', userId: USER_ID },
      expect.any(String),
    );
  });

  it('turns control characters (NUL included) in the Google name into single spaces', async () => {
    googleMock.verifyIdToken.mockResolvedValue({
      getPayload: () => claims({ name: 'Ada\u0000\u000aLovelace\u001f' }),
    });
    const { ops } = run([[], [], [row({ googleId: SUB })], []]);
    await loginOrRegisterWithGoogle(TOKEN);
    const values = stepArg(insertsInto(ops, users)[0]!, 'values') as { displayName: string };
    expect(values.displayName).toBe('Ada Lovelace');
  });

  it('falls back to the email when the name is only control characters', async () => {
    googleMock.verifyIdToken.mockResolvedValue({ getPayload: () => claims({ name: '\u0000' }) });
    const { ops } = run([[], [], [row({ googleId: SUB })], []]);
    await loginOrRegisterWithGoogle(TOKEN);
    const values = stepArg(insertsInto(ops, users)[0]!, 'values') as { displayName: string };
    expect(values.displayName).toBe('ada@example.com');
  });

  it('drops a Google picture containing a control character to null', async () => {
    googleMock.verifyIdToken.mockResolvedValue({
      getPayload: () => claims({ picture: 'https://example.com/a\u0000.png' }),
    });
    const { ops } = run([[], [], [row({ googleId: SUB })], []]);
    await loginOrRegisterWithGoogle(TOKEN);
    const values = stepArg(insertsInto(ops, users)[0]!, 'values') as { avatarUrl: unknown };
    expect(values.avatarUrl).toBeNull();
  });

  it('caps displayName at 100 and falls back to the email when the name is blank', async () => {
    googleMock.verifyIdToken.mockResolvedValue({
      getPayload: () => claims({ name: 'x'.repeat(150), picture: undefined }),
    });
    const first = run([[], [], [row({ googleId: SUB })], []]);
    await loginOrRegisterWithGoogle(TOKEN);
    const firstValues = stepArg(insertsInto(first.ops, users)[0]!, 'values') as {
      displayName: string;
      avatarUrl: unknown;
    };
    expect(firstValues.displayName).toBe('x'.repeat(100));
    expect(firstValues.avatarUrl).toBeNull();

    googleMock.verifyIdToken.mockResolvedValue({ getPayload: () => claims({ name: '   ' }) });
    const second = run([[], [], [row({ googleId: SUB })], []]);
    await loginOrRegisterWithGoogle(TOKEN);
    const secondValues = stepArg(insertsInto(second.ops, users)[0]!, 'values') as {
      displayName: string;
    };
    expect(secondValues.displayName).toBe('ada@example.com');
  });

  it('does not split a surrogate pair when capping displayName', async () => {
    const name = `${'x'.repeat(99)}\u{1F3B6}`;
    googleMock.verifyIdToken.mockResolvedValue({ getPayload: () => claims({ name }) });
    const { ops } = run([[], [], [row({ googleId: SUB })], []]);
    await loginOrRegisterWithGoogle(TOKEN);
    const values = stepArg(insertsInto(ops, users)[0]!, 'values') as { displayName: string };
    expect(values.displayName).toBe('x'.repeat(99));
  });

  /** Resolver that fails the users insert and answers the rest from a queue. */
  function failingInsert(error: unknown, rest: unknown[]) {
    const queue = [...rest];
    return (op: RecordedOp) => {
      if (op.root === 'insert' && op.steps[0]?.args[0] === users) return Promise.reject(error);
      return queue.length > 0 ? queue.shift() : [];
    };
  }

  const uniqueViolation = Object.assign(new Error('duplicate key'), { code: '23505' });

  it('re-selects by google_id after a unique violation and signs that row in as existing', async () => {
    const { ops } = run([], failingInsert(uniqueViolation, [[], [], [row({ googleId: SUB })], []]));

    const result = await loginOrRegisterWithGoogle(TOKEN);

    expect(result.isNewUser).toBe(false);
    const selects = ops.filter((op) => op.root === 'select');
    expect(selects).toHaveLength(3);
    const reselect = whereOf(selects[2], dialect as never);
    expect(reselect.sql).toContain('"google_id"');
    expect(reselect.sql).not.toContain('"email"');
    expect(reselect.params).toEqual([SUB]);
  });

  it('unwraps a DrizzleQueryError-style cause when detecting the unique violation', async () => {
    const wrapped = Object.assign(new Error('Failed query: insert ... params: ada@example.com'), {
      cause: uniqueViolation,
    });
    run([], failingInsert(wrapped, [[], [], [row({ googleId: SUB })], []]));
    await expect(loginOrRegisterWithGoogle(TOKEN)).resolves.toMatchObject({ isNewUser: false });
  });

  it('409s when the unique violation is an email-only conflict (no google_id row)', async () => {
    const { ops } = run([], failingInsert(uniqueViolation, [[], [], []]));

    await expect(loginOrRegisterWithGoogle(TOKEN)).rejects.toThrow(ConflictError);

    expectNoSession(ops);
  });

  it('rethrows an insert error that is neither a unique nor a check violation', async () => {
    const boom = new Error('connection reset');
    run([], failingInsert(boom, [[], []]));
    await expect(loginOrRegisterWithGoogle(TOKEN)).rejects.toBe(boom);
  });

  it('401s a non-ASCII Google email with no insert', async () => {
    googleMock.verifyIdToken.mockResolvedValue({
      getPayload: () => claims({ email: 'jürgen@example.com' }),
    });
    const { ops } = run([[]]);

    const err = await loginOrRegisterWithGoogle(TOKEN).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as UnauthorizedError).message).toBe(
      "This Google account's email address can't be used here",
    );
    expect(insertsInto(ops, users)).toHaveLength(0);
    expect(loggedValues()).not.toContain('rgen');
  });

  it('maps a check violation (23514) on insert to a 401 plus an error log, never a 500', async () => {
    const check = Object.assign(new Error('check failed'), { code: '23514' });
    const { ops } = run([], failingInsert(check, [[], []]));

    const err = await loginOrRegisterWithGoogle(TOKEN).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect(logger.error).toHaveBeenCalledWith(
      { event: 'google_sign_in', outcome: 'rejected_email_check' },
      expect.any(String),
    );
    expectNoSession(ops);
  });

  it('constructs the OAuth2Client once across two calls', async () => {
    vi.resetModules();
    googleMock.constructed.mockClear();
    const freshConfig = (await import('../../../../src/config/index')).config;
    (freshConfig.google as { clientId?: string }).clientId = CLIENT_ID;
    const fresh = await import('../../../../src/modules/auth/auth.service');
    const freshDb = (await import('../../../../src/db/client')).db;
    installFakeDb(freshDb as never, [[row({ googleId: SUB })], [], [row({ googleId: SUB })], []]);

    await fresh.loginOrRegisterWithGoogle(TOKEN);
    await fresh.loginOrRegisterWithGoogle(TOKEN);

    expect(googleMock.constructed).toHaveBeenCalledTimes(1);
    expect(googleMock.constructed).toHaveBeenCalledWith(CLIENT_ID);
  });
});

describe('ServiceUnavailableError', () => {
  it('maps to statusCode 503 and SERVICE_UNAVAILABLE', () => {
    expect(new ServiceUnavailableError()).toMatchObject({
      statusCode: 503,
      code: 'SERVICE_UNAVAILABLE',
    });
  });
});

describe('NotImplementedError', () => {
  it('maps to statusCode 501, matching the soft-gate loginOrRegisterWithGoogle relies on', () => {
    expect(new NotImplementedError()).toMatchObject({
      statusCode: 501,
      code: 'NOT_IMPLEMENTED',
    });
  });
});

describe('rotateRefreshToken', () => {
  const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
  const jwtConfig = config.jwt as { refreshReuseGraceSeconds: number };
  const originalGrace = jwtConfig.refreshReuseGraceSeconds;
  let events: string[];
  let outsideUpdates: RecordedStep[][];

  function dbUser(overrides: Record<string, unknown> = {}) {
    return {
      id: USER_ID,
      email: 'a@b.com',
      displayName: 'Ada',
      role: 'USER',
      avatarUrl: null,
      ...overrides,
    };
  }

  function tokenRow(overrides: Record<string, unknown> = {}) {
    return {
      userId: USER_ID,
      revokedAt: null,
      revokedReason: null,
      expiresAt: new Date(Date.now() + 60_000),
      ...overrides,
    };
  }

  function secondsAgo(n: number): Date {
    return new Date(Date.now() - n * 1000);
  }

  /** Runs the transaction callback against a fake and logs 'commit' once it resolves. */
  function installTx(results: unknown[]) {
    const fake = createFakeTx(results);
    vi.mocked(db.transaction).mockImplementation((async (cb: (tx: never) => Promise<unknown>) => {
      const out = await cb(fake.tx);
      events.push('commit');
      return out;
    }) as never);
    return fake;
  }

  function revokeAllSetArg(): unknown {
    return outsideUpdates[0]?.find((step) => step.name === 'set')?.args[0];
  }

  beforeEach(() => {
    events = [];
    outsideUpdates = [];
    jwtConfig.refreshReuseGraceSeconds = 30;
    vi.mocked(db.update).mockImplementation((() => {
      events.push('db.update');
      const steps: RecordedStep[] = [];
      outsideUpdates.push(steps);
      return fakeChain([], steps);
    }) as never);
  });

  afterEach(() => {
    jwtConfig.refreshReuseGraceSeconds = originalGrace;
    vi.resetAllMocks();
  });

  it('rotates: marks the old token ROTATED, re-reads the user, inserts the new token in the tx', async () => {
    const { ops } = installTx([[{ userId: USER_ID }], [dbUser({ role: 'ADMIN' })], []]);

    const result = await rotateRefreshToken('old-raw-token');

    expect(ops.map((op) => op.root)).toEqual(['update', 'select', 'insert']);
    const [update] = updatesOf(ops, refreshTokens);
    expect(stepArg(update!, 'set')).toMatchObject({ revokedReason: 'ROTATED' });
    const where = whereOf(update, dialect as never);
    expect(where.sql).toContain('"revoked_at" is null');
    expect(where.sql).toContain('"expires_at" >');
    expect(insertsInto(ops, refreshTokens)).toHaveLength(1);
    // The role comes from the freshly read row, not from anything the old token carried.
    expect(verifyAccessToken(result.accessToken)).toMatchObject({ sub: USER_ID, role: 'ADMIN' });
    expect(result.user.role).toBe('ADMIN');
    expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    expect(outsideUpdates).toHaveLength(0);
  });

  it('401s as invalid when no row matches the hash', async () => {
    installTx([[], []]);
    await expect(rotateRefreshToken('nope')).rejects.toThrow('Invalid refresh token');
    expect(outsideUpdates).toHaveLength(0);
  });

  it('401s as expired when the row is unrevoked but the conditional update missed', async () => {
    installTx([[], [tokenRow({ expiresAt: secondsAgo(5) })]]);
    await expect(rotateRefreshToken('old')).rejects.toThrow('Refresh token expired');
    expect(outsideUpdates).toHaveLength(0);
  });

  it('treats a ROTATED token inside the grace window as superseded: 401 with a reason, no revoke-all', async () => {
    installTx([[], [tokenRow({ revokedAt: secondsAgo(5), revokedReason: 'ROTATED' })]]);

    const err = await rotateRefreshToken('old').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as UnauthorizedError).details).toEqual({ reason: 'ROTATED_RECENTLY' });
    expect(outsideUpdates).toHaveLength(0);
  });

  it('revokes every session as REUSE_DETECTED when a ROTATED token is replayed past the grace window', async () => {
    installTx([[], [tokenRow({ revokedAt: secondsAgo(60), revokedReason: 'ROTATED' })]]);

    const err = await rotateRefreshToken('old').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as UnauthorizedError).details).toBeUndefined();
    expect(outsideUpdates).toHaveLength(1);
    expect(revokeAllSetArg()).toMatchObject({ revokedReason: 'REUSE_DETECTED' });
  });

  it.each(['LOGOUT', 'REUSE_DETECTED', 'PASSWORD_RESET', null])(
    'treats a just-revoked %s token as reuse, not grace',
    async (reason) => {
      installTx([[], [tokenRow({ revokedAt: secondsAgo(1), revokedReason: reason })]]);
      await expect(rotateRefreshToken('old')).rejects.toThrow(UnauthorizedError);
      expect(outsideUpdates).toHaveLength(1);
    },
  );

  it('gives no grace when JWT_REFRESH_REUSE_GRACE_SECONDS is 0', async () => {
    jwtConfig.refreshReuseGraceSeconds = 0;
    installTx([[], [tokenRow({ revokedAt: new Date(), revokedReason: 'ROTATED' })]]);
    await expect(rotateRefreshToken('old')).rejects.toThrow(UnauthorizedError);
    expect(outsideUpdates).toHaveLength(1);
  });

  it('still throws a 401 and logs an error when revoke-all fails after reuse detection', async () => {
    installTx([[], [tokenRow({ revokedAt: secondsAgo(60), revokedReason: 'ROTATED' })]]);
    const dbError = new Error('connection reset');
    vi.mocked(db.update).mockImplementation((() => {
      throw dbError;
    }) as never);

    const err = await rotateRefreshToken('old').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as UnauthorizedError).message).toBe('Invalid refresh token');
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_ID, err: dbError },
      'Failed to revoke sessions after reuse detection',
    );
  });

  it('runs revoke-all after the transaction has committed', async () => {
    installTx([[], [tokenRow({ revokedAt: secondsAgo(60), revokedReason: 'ROTATED' })]]);
    await rotateRefreshToken('old').catch(() => undefined);
    expect(events).toEqual(['commit', 'db.update']);
  });
});

describe('revoke helpers', () => {
  let recorded: RecordedStep[][];

  beforeEach(() => {
    recorded = [];
    vi.mocked(db.update).mockImplementation((() => {
      const steps: RecordedStep[] = [];
      recorded.push(steps);
      return fakeChain([], steps);
    }) as never);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('write the reason and skip rows that are already revoked', async () => {
    await revokeRefreshToken('hash', 'LOGOUT');
    await revokeAllUserTokens('user-1', 'PASSWORD_RESET');

    const reasons = recorded.map((steps) => steps.find((s) => s.name === 'set')?.args[0]);
    expect(reasons[0]).toMatchObject({ revokedReason: 'LOGOUT' });
    expect(reasons[1]).toMatchObject({ revokedReason: 'PASSWORD_RESET' });

    for (const steps of recorded) {
      const op = { root: 'update', steps };
      expect(whereOf(op, dialect as never).sql).toContain('"revoked_at" is null');
    }
  });
});

describe('requestPasswordReset', () => {
  const devOnly = config.devOnly as { logResetLinks: boolean };
  const mutableConfig = config as { frontendUrl?: string };
  const originalFrontendUrl = mutableConfig.frontendUrl;
  const user = { id: USER_ID, email: 'ada@example.com' };

  function logged(): string {
    return JSON.stringify([
      vi.mocked(logger.info).mock.calls,
      vi.mocked(logger.warn).mock.calls,
      vi.mocked(logger.error).mock.calls,
    ]);
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    devOnly.logResetLinks = false;
    mutableConfig.frontendUrl = originalFrontendUrl;
  });

  it('logs no reset link by default, so no token reaches a log line', async () => {
    installFakeDb(db as never, [[user], []]);
    await requestPasswordReset('ada@example.com');
    expect(logged()).not.toContain('reset-password');
    expect(logged()).not.toContain('token=');
  });

  it('with DEV_LOG_RESET_LINKS on, logs a link on the configured frontend origin', async () => {
    devOnly.logResetLinks = true;
    mutableConfig.frontendUrl = 'https://app.example';
    installFakeDb(db as never, [[user], []]);
    await requestPasswordReset('ada@example.com');

    const call = vi.mocked(logger.info).mock.calls.find((c) => 'resetUrl' in (c[0] as object));
    const url = new URL((call![0] as { resetUrl: string }).resetUrl);
    expect(url.origin).toBe('https://app.example');
    expect(url.pathname).toBe('/reset-password');
    expect(url.searchParams.get('token')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('logs nothing for an unknown email, even with the flag on', async () => {
    devOnly.logResetLinks = true;
    mutableConfig.frontendUrl = 'https://app.example';
    installFakeDb(db as never, [[]]);
    await requestPasswordReset('nobody@example.com');
    expect(logger.info).not.toHaveBeenCalled();
  });
});

describe('resetPassword', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('consumes the token with a conditional UPDATE guarded by used_at IS NULL and expiry', async () => {
    const { ops } = installFakeDb(db as never, [[{ userId: USER_ID }], [], [], []]);
    await resetPassword('raw-token', 'new-password-123');

    const consume = updatesOf(ops, passwordResetTokens);
    expect(consume).toHaveLength(2); // the consume, then the sibling invalidation
    const { sql, params } = whereOf(consume[0], dialect);
    expect(sql).toContain('"token_hash" = $1');
    expect(sql).toContain('"used_at" is null');
    expect(sql).toContain('"expires_at" > $');
    expect(params[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(consume[0]!.steps.some((st) => st.name === 'returning')).toBe(true);
  });

  it('throws the invalid-token error and writes no password when nothing is consumed', async () => {
    const { ops } = installFakeDb(db as never, [[]]);
    const err = await resetPassword('raw-token', 'new-password-123').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe('Invalid or expired reset token');
    expect(updatesOf(ops, users)).toHaveLength(0);
    expect(updatesOf(ops, refreshTokens)).toHaveLength(0);
  });

  it('on success consumes once, then sets the password and revokes sessions, in one transaction', async () => {
    const { ops } = installFakeDb(db as never, [[{ userId: USER_ID }], [], [], []]);
    // Any write through the bare pool handle (outside the transaction) must fail the test.
    vi.mocked(db.update).mockImplementation(() => {
      throw new Error('write outside the transaction');
    });
    await resetPassword('raw-token', 'new-password-123');

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(ops.map((o) => (o.root === 'update' ? o.steps[0]!.args[0] : o.root))).toEqual([
      passwordResetTokens,
      passwordResetTokens,
      users,
      refreshTokens,
    ]);
    const set = stepArg(ops[2]!, 'set') as { passwordHash: string };
    expect(set.passwordHash).toMatch(/^\$2[aby]\$12\$/);
    const revoke = stepArg(ops[3]!, 'set') as { revokedReason: string };
    expect(revoke.revokedReason).toBe('PASSWORD_RESET');
    expect(whereOf(ops[2], dialect).params).toContain(USER_ID);
    expect(whereOf(ops[3], dialect).params).toContain(USER_ID);
  });

  it('invalidates the other unused reset tokens with the same timestamp, right after the consume', async () => {
    const { ops } = installFakeDb(db as never, [[{ userId: USER_ID }], [], [], []]);
    await resetPassword('raw-token', 'new-password-123');

    const sibling = ops[1]!;
    expect(sibling.root).toBe('update');
    expect(sibling.steps[0]!.args[0]).toBe(passwordResetTokens);
    const { sql, params } = whereOf(sibling, dialect);
    expect(sql).toContain('"user_id" = $1');
    expect(sql).toContain('"used_at" is null');
    expect(sql).not.toContain('token_hash');
    expect(params).toContain(USER_ID);
    const consumeSet = stepArg(ops[0]!, 'set') as { usedAt: Date };
    expect(stepArg(sibling, 'set')).toEqual({ usedAt: consumeSet.usedAt });
  });

  it('maps a 40P01 deadlock from the transaction to the invalid-token error', async () => {
    vi.mocked(db.transaction).mockRejectedValue(
      Object.assign(new Error('deadlock'), { code: '40P01' }),
    );
    const err = await resetPassword('raw-token', 'new-password-123').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe('Invalid or expired reset token');
    // The user sees the same 400 as any losing redeem, so the log is the only trace of a deadlock.
    expect(logger.error).toHaveBeenCalledWith(
      { event: 'password_reset', outcome: 'deadlock' },
      'Password reset deadlocked',
    );
  });

  it('lets a non-deadlock transaction error propagate unchanged', async () => {
    const boom = Object.assign(new Error('connection lost'), { code: '08006' });
    vi.mocked(db.transaction).mockRejectedValue(boom);
    await expect(resetPassword('raw-token', 'new-password-123')).rejects.toBe(boom);
  });
});
