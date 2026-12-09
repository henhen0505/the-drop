import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { createHash } from 'node:crypto';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';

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
// The throttle store is its own module (login-throttle-store.ts) and these tests are about the
// service's own statements, so allowStore() lets every claim through (it runs before each test,
// because resetAllMocks clears it). Each mock also asserts it is never called inside a transaction
// callback (rule T2). The throttle cases are in login-throttle-flow.test.ts.
vi.mock('../../../../src/modules/auth/login-throttle-store', () => ({
  claimBucket: vi.fn(),
  readRejection: vi.fn(),
  refundAccount: vi.fn(),
  spendDeviceTrustGrant: vi.fn(),
}));

import { config } from '../../../../src/config/index';
import { db } from '../../../../src/db/client';
import { users } from '../../../../src/db/schema/users';
import {
  refreshTokens,
  passwordResetTokens,
  type RefreshRevokeReason,
} from '../../../../src/db/schema/auth';
import { logger } from '../../../../src/utils/logger';
import * as throttleStore from '../../../../src/modules/auth/login-throttle-store';
import {
  classifyRevokedReplay,
  createRefreshToken,
  loginOrRegisterWithGoogle,
  loginUser,
  logoutSession,
  registerUser,
  requestPasswordReset,
  resetLinkFor,
  resetPassword,
  revokeAllUserTokens,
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
  inTransaction,
  insertsInto,
  installFakeDb,
  installFakeDbTrappingPool as trapPool,
  stepArg,
  updatesOf,
  whereOf,
} from '../../../helpers/fake-db';
import type { OpResolver, RecordedOp } from '../../../helpers/fake-db';

function allowStore(): void {
  const outside = <T>(value: T): T => {
    if (inTransaction()) throw new Error('throttle store called inside a transaction callback');
    return value;
  };
  vi.mocked(throttleStore.claimBucket).mockImplementation(async () => outside(1));
  vi.mocked(throttleStore.readRejection).mockImplementation(async () =>
    outside({ locked: false, retryAfterSeconds: 1 }),
  );
  vi.mocked(throttleStore.refundAccount).mockImplementation(async () => outside(true));
  vi.mocked(throttleStore.spendDeviceTrustGrant).mockImplementation(async () => outside(true));
}

beforeEach(allowStore);

const dialect = new PgDialect();
const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const FAMILY_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

// The trap lives in helpers/fake-db.ts, shared with login-throttle-flow.test.ts.
function installFakeDbTrappingPool(results: unknown[] = [], resolver?: OpResolver) {
  return trapPool(db as never, results, resolver);
}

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
    return installFakeDbTrappingPool(results, resolver);
  }

  function loggedValues(): string {
    return JSON.stringify([
      vi.mocked(logger.info).mock.calls,
      vi.mocked(logger.warn).mock.calls,
      vi.mocked(logger.error).mock.calls,
    ]);
  }

  /** Queue for a brand-new user: sub lookup, email lookup, insert, then session issue (lock, re-read, insert). */
  function newUserQueue(created: Record<string, unknown>) {
    return [[], [], [created], [], [created], []];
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
    const existing = row({ googleId: SUB });
    const { ops } = run([[existing], [], [existing], []]);

    const result = await loginOrRegisterWithGoogle(TOKEN);

    expect(result.isNewUser).toBe(false);
    expect(result.user.id).toBe(USER_ID);
    // The sub lookup, then the re-read under the session lock: no email lookup, no user write.
    expect(ops.filter((op) => op.root === 'select')).toHaveLength(2);
    expect(whereOf(ops.filter((op) => op.root === 'select')[1], dialect as never).sql).toContain(
      '"id"',
    );
    expect(insertsInto(ops, users)).toHaveLength(0);
    expect(ops.filter((op) => op.root === 'update')).toHaveLength(0);
    expect(insertsInto(ops, refreshTokens)).toHaveLength(1);
    expect(whereOf(ops[0], dialect as never).sql).toContain('"google_id"');
  });

  it('issues the session under the lock: lock, then the users re-read, then the insert', async () => {
    const existing = row({ googleId: SUB });
    const { ops } = run([[existing], [], [existing], []]);

    await loginOrRegisterWithGoogle(TOKEN);

    expect(ops.map((op) => op.root)).toEqual(['select', 'execute', 'select', 'insert']);
  });

  it.each([
    ['the google_id was unlinked', row({ googleId: null })],
    ['the google_id changed', row({ googleId: 'other-sub' })],
    ['the row is gone', undefined],
  ])('401s and inserts nothing when %s before the session is issued', async (_name, fresh) => {
    const { ops } = run([[row({ googleId: SUB })], [], fresh ? [fresh] : []]);

    const err = await loginOrRegisterWithGoogle(TOKEN).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as UnauthorizedError).message).toBe('Google sign-in failed. Please try again.');
    expect(insertsInto(ops, refreshTokens)).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalledWith(
      { event: 'google_sign_in', outcome: 'credential_changed', userId: USER_ID },
      expect.any(String),
    );
  });

  it('signs the access token from the re-read row, not the first read', async () => {
    run([[row({ googleId: SUB })], [], [row({ googleId: SUB, role: 'ADMIN' })], []]);
    const result = await loginOrRegisterWithGoogle(TOKEN);
    expect(verifyAccessToken(result.accessToken).role).toBe('ADMIN');
    expect(result.user.role).toBe('ADMIN');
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
    const { ops } = run(newUserQueue(created));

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

  it('stores a mixed-case verified Google email in lower case', async () => {
    googleMock.verifyIdToken.mockResolvedValue({
      getPayload: () => claims({ email: 'Ada@Example.COM', name: undefined }),
    });
    const { ops } = run(newUserQueue(row({ googleId: SUB })));

    await loginOrRegisterWithGoogle(TOKEN);

    const values = stepArg(insertsInto(ops, users)[0]!, 'values') as {
      email: string;
      displayName: string;
    };
    expect(values.email).toBe('ada@example.com');
    expect(values.displayName).toBe('ada@example.com');
    // The collision lookup uses the same normalized address.
    expect(whereOf(ops[1], dialect as never).params).toEqual(['ada@example.com']);
  });

  it('turns control characters (NUL included) in the Google name into single spaces', async () => {
    googleMock.verifyIdToken.mockResolvedValue({
      getPayload: () => claims({ name: 'Ada\u0000\u000aLovelace\u001f' }),
    });
    const { ops } = run(newUserQueue(row({ googleId: SUB })));
    await loginOrRegisterWithGoogle(TOKEN);
    const values = stepArg(insertsInto(ops, users)[0]!, 'values') as { displayName: string };
    expect(values.displayName).toBe('Ada Lovelace');
  });

  it('falls back to the email when the name is only control characters', async () => {
    googleMock.verifyIdToken.mockResolvedValue({ getPayload: () => claims({ name: '\u0000' }) });
    const { ops } = run(newUserQueue(row({ googleId: SUB })));
    await loginOrRegisterWithGoogle(TOKEN);
    const values = stepArg(insertsInto(ops, users)[0]!, 'values') as { displayName: string };
    expect(values.displayName).toBe('ada@example.com');
  });

  it('drops a Google picture containing a control character to null', async () => {
    googleMock.verifyIdToken.mockResolvedValue({
      getPayload: () => claims({ picture: 'https://example.com/a\u0000.png' }),
    });
    const { ops } = run(newUserQueue(row({ googleId: SUB })));
    await loginOrRegisterWithGoogle(TOKEN);
    const values = stepArg(insertsInto(ops, users)[0]!, 'values') as { avatarUrl: unknown };
    expect(values.avatarUrl).toBeNull();
  });

  it('caps displayName at 100 and falls back to the email when the name is blank', async () => {
    googleMock.verifyIdToken.mockResolvedValue({
      getPayload: () => claims({ name: 'x'.repeat(150), picture: undefined }),
    });
    const first = run(newUserQueue(row({ googleId: SUB })));
    await loginOrRegisterWithGoogle(TOKEN);
    const firstValues = stepArg(insertsInto(first.ops, users)[0]!, 'values') as {
      displayName: string;
      avatarUrl: unknown;
    };
    expect(firstValues.displayName).toBe('x'.repeat(100));
    expect(firstValues.avatarUrl).toBeNull();

    googleMock.verifyIdToken.mockResolvedValue({ getPayload: () => claims({ name: '   ' }) });
    const second = run(newUserQueue(row({ googleId: SUB })));
    await loginOrRegisterWithGoogle(TOKEN);
    const secondValues = stepArg(insertsInto(second.ops, users)[0]!, 'values') as {
      displayName: string;
    };
    expect(secondValues.displayName).toBe('ada@example.com');
  });

  it('does not split a surrogate pair when capping displayName', async () => {
    const name = `${'x'.repeat(99)}\u{1F3B6}`;
    googleMock.verifyIdToken.mockResolvedValue({ getPayload: () => claims({ name }) });
    const { ops } = run(newUserQueue(row({ googleId: SUB })));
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
    // The rejected insert consumes no slot: the third result is the re-select of the raced row.
    const { ops } = run([], failingInsert(uniqueViolation, newUserQueue(row({ googleId: SUB }))));

    const result = await loginOrRegisterWithGoogle(TOKEN);

    expect(result.isNewUser).toBe(false);
    const selects = ops.filter((op) => op.root === 'select');
    expect(selects).toHaveLength(4);
    const reselect = whereOf(selects[2], dialect as never);
    expect(reselect.sql).toContain('"google_id"');
    expect(reselect.sql).not.toContain('"email"');
    expect(reselect.params).toEqual([SUB]);
  });

  it('unwraps a DrizzleQueryError-style cause when detecting the unique violation', async () => {
    const wrapped = Object.assign(new Error('Failed query: insert ... params: ada@example.com'), {
      cause: uniqueViolation,
    });
    run([], failingInsert(wrapped, newUserQueue(row({ googleId: SUB }))));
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

  it.each(['\u212Aate@example.com', '\u00A0ada@example.com'])(
    'does not fold %j into an ASCII address: 401, no email lookup, no insert',
    async (email) => {
      googleMock.verifyIdToken.mockResolvedValue({ getPayload: () => claims({ email }) });
      const { ops } = run([[]]);

      const err = await loginOrRegisterWithGoogle(TOKEN).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(UnauthorizedError);
      expect((err as UnauthorizedError).message).toBe(
        "This Google account's email address can't be used here",
      );
      // Only the sub lookup ran.
      expect(ops.filter((op) => op.root === 'select')).toHaveLength(1);
      expect(insertsInto(ops, users)).toHaveLength(0);
    },
  );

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
    const returning = row({ googleId: SUB });
    // Per call: sub lookup, lock, re-read, session insert.
    const oneCall = [[returning], [], [returning], []];
    installFakeDb(freshDb as never, [...oneCall, ...oneCall]);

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

describe('classifyRevokedReplay', () => {
  const NOW = new Date('2026-12-08T12:00:00Z');
  const GRACE = 30_000;
  const at = (msAgo: number) => new Date(NOW.getTime() - msAgo);
  const classify = (revokedReason: RefreshRevokeReason | null, msAgo: number, graceMs = GRACE) =>
    classifyRevokedReplay({ revokedAt: at(msAgo), revokedReason }, NOW, graceMs);

  it.each([
    ['ROTATED', 5_000, GRACE, 'withinGrace'],
    ['ROTATED', 60_000, GRACE, 'reuse'],
    ['ROTATED', 5_000, 0, 'reuse'],
    ['LOGOUT', 5_000, GRACE, 'ended'],
    ['LOGOUT', 60_000, GRACE, 'ended'],
    ['LOGOUT', 5_000, 0, 'ended'],
    ['PASSWORD_RESET', 5_000, GRACE, 'ended'],
    ['PASSWORD_RESET', 60_000, GRACE, 'ended'],
    ['PASSWORD_RESET', 5_000, 0, 'ended'],
    ['REUSE_DETECTED', 5_000, GRACE, 'ended'],
    ['REUSE_DETECTED', 60_000, GRACE, 'ended'],
    ['REUSE_DETECTED', 5_000, 0, 'ended'],
    [null, 5_000, GRACE, 'reuse'],
    [null, 60_000, GRACE, 'reuse'],
    [null, 5_000, 0, 'reuse'],
  ] as const)('%s revoked %i ms ago, grace %i ms: %s', (reason, msAgo, graceMs, expected) => {
    expect(classify(reason, msAgo, graceMs)).toBe(expected);
  });

  it('keeps the grace rule at the boundaries: equal is within, one ms over is reuse', () => {
    expect(classify('ROTATED', GRACE)).toBe('withinGrace');
    expect(classify('ROTATED', GRACE + 1)).toBe('reuse');
  });

  it('treats a revoked_at in the future (clock skew) as within grace', () => {
    expect(classify('ROTATED', -5_000)).toBe('withinGrace');
  });
});

describe('createRefreshToken', () => {
  it('requires an executor', () => {
    const withoutExecutor = () =>
      // @ts-expect-error an executor is required: a default of db would be the pool-hang hazard under S
      createRefreshToken(USER_ID);
    expect(withoutExecutor).toBeTypeOf('function');
    // tests/ is outside tsconfig, so the directive above isn't compiled; a default value would drop this count.
    expect(createRefreshToken.length).toBe(3);
  });

  it('inserts into the family it is given, or lets the column default start a new one', async () => {
    const { tx, ops } = createFakeTx([[], []]);
    await createRefreshToken(USER_ID, tx, FAMILY_ID);
    await createRefreshToken(USER_ID, tx);

    const [inherited, fresh] = insertsInto(ops, refreshTokens);
    expect(stepArg(inherited!, 'values')).toMatchObject({ userId: USER_ID, familyId: FAMILY_ID });
    expect((stepArg(fresh!, 'values') as { familyId?: string }).familyId).toBeUndefined();
  });
});

describe('rotateRefreshToken', () => {
  const OTHER_FAMILY_MEMBER = { id: 'live-row' };
  const jwtConfig = config.jwt as { refreshReuseGraceSeconds: number };
  const originalGrace = jwtConfig.refreshReuseGraceSeconds;
  let events: string[];
  let txs: { ops: RecordedOp[] }[];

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
      familyId: FAMILY_ID,
      revokedAt: null,
      revokedReason: null,
      expiresAt: new Date(Date.now() + 60_000),
      ...overrides,
    };
  }

  function secondsAgo(n: number): Date {
    return new Date(Date.now() - n * 1000);
  }

  /**
   * Each db.transaction() call runs against its own fake. The first one is fed `results`; any later
   * one gets an empty queue. Logs begin/commit so ordering can be asserted.
   */
  function installTx(results: unknown[], resolver?: OpResolver) {
    vi.mocked(db.transaction).mockImplementation((async (cb: (tx: never) => Promise<unknown>) => {
      const fake = createFakeTx(txs.length === 0 ? results : [], resolver);
      txs.push(fake);
      events.push('begin');
      const out = await cb(fake.tx);
      events.push('commit');
      return out;
    }) as never);
  }

  /** The loss path's queue: plain read, lock, conditional update misses, re-read, then `rest`. */
  function lost(reread: Record<string, unknown> | undefined, ...rest: unknown[]) {
    return [[tokenRow()], [], [], reread ? [reread] : [], ...rest];
  }

  /** The reuse branch's revoke-all runs inside the rotation transaction: its UPDATE is the last op. */
  function revokeAllSet(): unknown {
    const update = txs[0]?.ops.filter((op) => op.root === 'update').pop();
    return update && stepArg(update, 'set');
  }

  const REUSE_OPS = ['select', 'execute', 'update', 'select', 'execute', 'update'];

  beforeEach(() => {
    events = [];
    txs = [];
    jwtConfig.refreshReuseGraceSeconds = 30;
  });

  afterEach(() => {
    jwtConfig.refreshReuseGraceSeconds = originalGrace;
    vi.resetAllMocks();
  });

  it('rotates in the order select, lock, update, select, insert, and the successor inherits the family', async () => {
    installTx([
      [tokenRow()],
      [],
      [{ userId: USER_ID, familyId: FAMILY_ID }],
      [dbUser({ role: 'ADMIN' })],
      [],
    ]);

    const result = await rotateRefreshToken('old-raw-token');

    const { ops } = txs[0]!;
    expect(ops.map((op) => op.root)).toEqual(['select', 'execute', 'update', 'select', 'insert']);
    const [update] = updatesOf(ops, refreshTokens);
    expect(stepArg(update!, 'set')).toMatchObject({ revokedReason: 'ROTATED' });
    const where = whereOf(update, dialect as never);
    expect(where.sql).toContain('"revoked_at" is null');
    expect(where.sql).toContain('"expires_at" >');
    expect(update!.steps.find((st) => st.name === 'returning')!.args[0]).toMatchObject({
      userId: refreshTokens.userId,
      familyId: refreshTokens.familyId,
    });
    const [insert] = insertsInto(ops, refreshTokens);
    expect(stepArg(insert!, 'values')).toMatchObject({ userId: USER_ID, familyId: FAMILY_ID });
    // The role comes from the freshly read row, not from anything the old token carried.
    expect(verifyAccessToken(result.accessToken)).toMatchObject({ sub: USER_ID, role: 'ADMIN' });
    expect(result.user.role).toBe('ADMIN');
    expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    expect(txs).toHaveLength(1);
  });

  it('401s as invalid on an unknown hash, before taking the lock', async () => {
    installTx([[]]);
    await expect(rotateRefreshToken('nope')).rejects.toThrow('Invalid refresh token');
    expect(txs[0]!.ops.map((op) => op.root)).toEqual(['select']);
  });

  it('401s as invalid when the row is gone by the time the lock is held', async () => {
    installTx(lost(undefined));
    await expect(rotateRefreshToken('old')).rejects.toThrow('Invalid refresh token');
    expect(txs).toHaveLength(1);
  });

  it('401s as expired when the row is unrevoked but the conditional update missed', async () => {
    installTx(lost(tokenRow({ expiresAt: secondsAgo(5) })));
    await expect(rotateRefreshToken('old')).rejects.toThrow('Refresh token expired');
    expect(txs).toHaveLength(1);
  });

  it('treats a ROTATED token inside the grace window of a live family as superseded', async () => {
    installTx(
      lost(tokenRow({ revokedAt: secondsAgo(5), revokedReason: 'ROTATED' }), [OTHER_FAMILY_MEMBER]),
    );

    const err = await rotateRefreshToken('old').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as UnauthorizedError).details).toEqual({ reason: 'ROTATED_RECENTLY' });
    expect(txs).toHaveLength(1);
    // The EXISTS probe filters on the family, a live row and an unexpired one.
    const probe = txs[0]!.ops[txs[0]!.ops.length - 1]!;
    const { sql, params } = whereOf(probe, dialect as never);
    expect(sql).toContain('"family_id" = $1');
    expect(sql).toContain('"revoked_at" is null');
    expect(sql).toContain('"expires_at" >');
    expect(params[0]).toBe(FAMILY_ID);
  });

  it('answers Session ended for a ROTATED token inside the grace window of a dead family', async () => {
    installTx(lost(tokenRow({ revokedAt: secondsAgo(5), revokedReason: 'ROTATED' }), []));

    const err = await rotateRefreshToken('old').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as UnauthorizedError).message).toBe('Session ended');
    expect((err as UnauthorizedError).details).toBeUndefined();
    expect(txs).toHaveLength(1);
    expect(logger.info).toHaveBeenCalledWith(
      { event: 'refresh', outcome: 'ended', userId: USER_ID },
      expect.any(String),
    );
  });

  it.each(['LOGOUT', 'REUSE_DETECTED', 'PASSWORD_RESET'] as const)(
    'answers Session ended for a %s token, with no family probe and no revoke-all',
    async (reason) => {
      installTx(lost(tokenRow({ revokedAt: secondsAgo(1), revokedReason: reason })));

      const err = await rotateRefreshToken('old').catch((e: unknown) => e);

      expect((err as UnauthorizedError).message).toBe('Session ended');
      expect((err as UnauthorizedError).details).toBeUndefined();
      expect(txs).toHaveLength(1);
      expect(txs[0]!.ops.map((op) => op.root)).toEqual(['select', 'execute', 'update', 'select']);
    },
  );

  it('revokes every session as REUSE_DETECTED when a ROTATED token is replayed past the grace window', async () => {
    installTx(lost(tokenRow({ revokedAt: secondsAgo(60), revokedReason: 'ROTATED' })));

    const err = await rotateRefreshToken('old').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as UnauthorizedError).message).toBe('Invalid refresh token');
    expect((err as UnauthorizedError).details).toBeUndefined();
    expect(revokeAllSet()).toMatchObject({ revokedReason: 'REUSE_DETECTED' });
    expect(txs).toHaveLength(1);
    expect(txs[0]!.ops.map((op) => op.root)).toEqual(REUSE_OPS);
  });

  it('treats a legacy NULL-reason revoked token as reuse', async () => {
    installTx(lost(tokenRow({ revokedAt: secondsAgo(1), revokedReason: null })));
    await expect(rotateRefreshToken('old')).rejects.toThrow('Invalid refresh token');
    expect(revokeAllSet()).toMatchObject({ revokedReason: 'REUSE_DETECTED' });
  });

  it('gives no grace when JWT_REFRESH_REUSE_GRACE_SECONDS is 0', async () => {
    jwtConfig.refreshReuseGraceSeconds = 0;
    installTx(lost(tokenRow({ revokedAt: new Date(), revokedReason: 'ROTATED' })));
    await expect(rotateRefreshToken('old')).rejects.toThrow('Invalid refresh token');
    expect(revokeAllSet()).toMatchObject({ revokedReason: 'REUSE_DETECTED' });
  });

  it('surfaces a 503 from the session lock during reuse revoke-all, never a 401', async () => {
    let locks = 0;
    installTx(lost(tokenRow({ revokedAt: secondsAgo(60), revokedReason: 'ROTATED' })), (op) => {
      // The second lock is revoke-all's. Postgres can't time out a re-take of S in the same
      // transaction; this stands in for any revoke-all failure.
      if (op.root === 'execute' && ++locks === 2) {
        return Promise.reject(Object.assign(new Error('lock timeout'), { code: '55P03' }));
      }
      return undefined;
    });

    const err = await rotateRefreshToken('old').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(err).not.toBeInstanceOf(UnauthorizedError);
    expect(revokeAllSet()).not.toMatchObject({ revokedReason: 'REUSE_DETECTED' });
    // The alarm is logged even though the revoke rolled back.
    expect(logger.warn).toHaveBeenCalledWith({ userId: USER_ID }, 'Refresh token reuse detected');
  });

  it('revokes inside the rotation transaction, which already holds the lock: one transaction', async () => {
    installTx(lost(tokenRow({ revokedAt: secondsAgo(60), revokedReason: 'ROTATED' })));
    await rotateRefreshToken('old').catch(() => undefined);
    expect(events).toEqual(['begin', 'commit']);
    expect(txs[0]!.ops.map((op) => op.root)).toEqual(REUSE_OPS);
  });
});

describe('logoutSession', () => {
  const OTHER_USER_ID = '11111111-2222-4333-8444-555555555555';
  const jwtConfig = config.jwt as { refreshReuseGraceSeconds: number };
  const originalGrace = jwtConfig.refreshReuseGraceSeconds;

  const presented = { userId: USER_ID, familyId: FAMILY_ID };
  const live = { revokedAt: null, revokedReason: null };
  const revoked = (reason: RefreshRevokeReason | null, secondsAgo: number) => ({
    revokedAt: new Date(Date.now() - secondsAgo * 1000),
    revokedReason: reason,
  });

  beforeEach(() => {
    jwtConfig.refreshReuseGraceSeconds = 30;
  });

  afterEach(() => {
    jwtConfig.refreshReuseGraceSeconds = originalGrace;
    vi.resetAllMocks();
  });

  it('returns unknown for an unknown hash: no lock, no write', async () => {
    const { ops } = installFakeDbTrappingPool([[]]);

    await expect(logoutSession('raw', USER_ID)).resolves.toBe('unknown');

    expect(ops.map((op) => op.root)).toEqual(['select']);
  });

  it("returns foreign for another user's token: no lock, no write, both ids logged", async () => {
    const { ops } = installFakeDbTrappingPool([[{ userId: OTHER_USER_ID, familyId: FAMILY_ID }]]);

    await expect(logoutSession('raw', USER_ID)).resolves.toBe('foreign');

    expect(ops.map((op) => op.root)).toEqual(['select']);
    expect(logger.info).toHaveBeenCalledWith(
      { event: 'logout', outcome: 'foreign', userId: USER_ID, tokenUserId: OTHER_USER_ID },
      expect.any(String),
    );
  });

  it("locks, then revokes the family's live rows as LOGOUT, scoped to family and user", async () => {
    const { ops } = installFakeDbTrappingPool([[presented], [], [live], []]);

    await expect(logoutSession('raw', USER_ID)).resolves.toBe('revoked');

    expect(ops.map((op) => op.root)).toEqual(['select', 'execute', 'select', 'update']);
    const update = ops[3]!;
    expect(update.steps[0]!.args[0]).toBe(refreshTokens);
    expect(stepArg(update, 'set')).toMatchObject({ revokedReason: 'LOGOUT' });
    const { sql, params } = whereOf(update, dialect as never);
    expect(sql).toContain('"family_id" = $1');
    expect(sql).toContain('"user_id" = $2');
    expect(sql).toContain('"revoked_at" is null');
    expect(params).toEqual([FAMILY_ID, USER_ID]);
    expect(db.transaction).toHaveBeenCalledTimes(1);
  });

  it('returns unknown when the row is gone by the time the lock is held', async () => {
    const { ops } = installFakeDbTrappingPool([[presented], [], []]);
    await expect(logoutSession('raw', USER_ID)).resolves.toBe('unknown');
    expect(ops.map((op) => op.root)).toEqual(['select', 'execute', 'select']);
  });

  it.each([
    ['a LOGOUT token', revoked('LOGOUT', 3600)],
    ['a PASSWORD_RESET token', revoked('PASSWORD_RESET', 5)],
    ['a REUSE_DETECTED token', revoked('REUSE_DETECTED', 5)],
    ['a ROTATED token inside the grace window', revoked('ROTATED', 5)],
  ])('ends the family for %s without a family probe', async (_name, row) => {
    const { ops } = installFakeDbTrappingPool([[presented], [], [row], []]);

    await expect(logoutSession('raw', USER_ID)).resolves.toBe('revoked');

    expect(ops.map((op) => op.root)).toEqual(['select', 'execute', 'select', 'update']);
    expect(stepArg(ops[3]!, 'set')).toMatchObject({ revokedReason: 'LOGOUT' });
  });

  it.each([
    ['a ROTATED token past the grace window', revoked('ROTATED', 60)],
    ['a legacy NULL-reason token', revoked(null, 5)],
  ])(
    'treats %s as reuse: revoke-all inside the same transaction, plus a warning',
    async (_n, row) => {
      const { ops } = installFakeDbTrappingPool([[presented], [], [row], [], []]);

      await expect(logoutSession('raw', USER_ID)).resolves.toBe('reuse');

      expect(db.transaction).toHaveBeenCalledTimes(1);
      expect(ops.map((op) => op.root)).toEqual([
        'select',
        'execute',
        'select',
        'execute',
        'update',
      ]);
      const update = ops[4]!;
      expect(stepArg(update, 'set')).toMatchObject({ revokedReason: 'REUSE_DETECTED' });
      const { sql, params } = whereOf(update, dialect as never);
      expect(sql).not.toContain('family_id');
      expect(params).toEqual([USER_ID]);
      expect(logger.warn).toHaveBeenCalledWith({ userId: USER_ID }, 'Refresh token reuse detected');
    },
  );

  it('treats a ROTATED token as reuse when the grace is 0', async () => {
    jwtConfig.refreshReuseGraceSeconds = 0;
    installFakeDbTrappingPool([[presented], [], [revoked('ROTATED', 1)], [], []]);
    await expect(logoutSession('raw', USER_ID)).resolves.toBe('reuse');
  });
});

describe('revokeAllUserTokens', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it('given the pool-backed db, opens its own transaction and takes the lock before the UPDATE', async () => {
    const { ops } = installFakeDb(db as never, [[], []]);

    await revokeAllUserTokens(USER_ID, 'PASSWORD_RESET', db);

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(ops.map((op) => op.root)).toEqual(['execute', 'update']);
    expect(stepArg(ops[1]!, 'set')).toMatchObject({ revokedReason: 'PASSWORD_RESET' });
    const { sql, params } = whereOf(ops[1], dialect as never);
    expect(sql).toContain('"user_id"');
    expect(sql).toContain('"revoked_at" is null');
    expect(params).toEqual([USER_ID]);
  });

  it('given a transaction, runs inside it and opens no other', async () => {
    const { tx, ops } = createFakeTx([[], []]);

    await revokeAllUserTokens(USER_ID, 'REUSE_DETECTED', tx);

    expect(db.transaction).not.toHaveBeenCalled();
    expect(ops.map((op) => op.root)).toEqual(['execute', 'update']);
  });

  it('requires an executor', () => {
    const withoutExecutor = () =>
      // @ts-expect-error an executor is required: a forgotten tx would wait on S from a second connection
      revokeAllUserTokens(USER_ID, 'LOGOUT');
    expect(withoutExecutor).toBeTypeOf('function');
    // tests/ is outside tsconfig, so the directive above isn't compiled; a default value would drop this count.
    expect(revokeAllUserTokens.length).toBe(3);
  });
});

describe('loginUser and registerUser session issue', () => {
  const PASSWORD = 'correct-horse-battery';
  const HASH = bcrypt.hashSync(PASSWORD, 4);
  const account = (overrides: Record<string, unknown> = {}) => ({
    id: USER_ID,
    email: 'ada@example.com',
    displayName: 'Ada',
    role: 'USER',
    avatarUrl: null,
    googleId: null,
    passwordHash: HASH,
    ...overrides,
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('inserts the refresh row only after the lock and the users re-read, in one transaction', async () => {
    const { ops } = installFakeDbTrappingPool([[account()], [], [account()], []]);

    const result = await loginUser({ email: 'ada@example.com', password: PASSWORD });

    expect(ops.map((op) => op.root)).toEqual(['select', 'execute', 'select', 'insert']);
    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(insertsInto(ops, refreshTokens)).toHaveLength(1);
    expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
  });

  it('signs the access token from the re-read row', async () => {
    installFakeDbTrappingPool([[account()], [], [account({ role: 'ADMIN' })], []]);
    const result = await loginUser({ email: 'ada@example.com', password: PASSWORD });
    expect(verifyAccessToken(result.accessToken).role).toBe('ADMIN');
  });

  it.each([
    ['the password hash changed (a reset won the race)', [account({ passwordHash: 'new-hash' })]],
    ['the password was removed', [account({ passwordHash: null })]],
    ['the row is gone', []],
  ])('401s with the usual message and inserts nothing when %s', async (_name, fresh) => {
    const { ops } = installFakeDbTrappingPool([[account()], [], fresh]);

    const err = await loginUser({ email: 'ada@example.com', password: PASSWORD }).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as UnauthorizedError).message).toBe('Invalid email or password');
    expect(insertsInto(ops, refreshTokens)).toHaveLength(0);
  });

  it('logs credential_changed at warn, with the user id', async () => {
    installFakeDbTrappingPool([[account()], [], [account({ passwordHash: 'new-hash' })]]);

    await loginUser({ email: 'ada@example.com', password: PASSWORD }).catch(() => undefined);

    expect(logger.warn).toHaveBeenCalledWith(
      { event: 'login', outcome: 'credential_changed', userId: USER_ID },
      expect.any(String),
    );
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('registers: insert the user, then lock, re-read and insert the session', async () => {
    // Skip the real cost-12 hash; the session guard compares against the hash that was written.
    vi.spyOn(bcrypt, 'hash').mockResolvedValue(HASH as never);
    const created = account();
    const { ops } = installFakeDbTrappingPool([[], [created], [], [created], []]);

    await registerUser({ email: 'ada@example.com', password: PASSWORD, displayName: 'Ada' });

    expect(ops.map((op) => op.root)).toEqual(['select', 'insert', 'execute', 'select', 'insert']);
    expect(insertsInto(ops, refreshTokens)).toHaveLength(1);
  });
});

describe('requestPasswordReset', () => {
  const devOnly = config.devOnly as { logResetLinks: boolean };
  const mutableConfig = config as { frontendUrl?: string };
  const originalFrontendUrl = mutableConfig.frontendUrl;
  const user = { id: USER_ID, email: 'ada@example.com', googleId: null, passwordHash: '$2b$12$x' };
  const googleUser = {
    id: USER_ID,
    email: 'ada@example.com',
    googleId: 'google-sub-1',
    passwordHash: null,
  };
  const linkedUser = { ...googleUser, passwordHash: '$2b$12$x' };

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

  it('a password account gets one reset token row and an issued line', async () => {
    const { ops } = installFakeDb(db as never, [[user], []]);
    await requestPasswordReset('ada@example.com');

    const inserts = insertsInto(ops, passwordResetTokens);
    expect(inserts).toHaveLength(1);
    expect(stepArg(inserts[0]!, 'values')).toMatchObject({
      userId: USER_ID,
      tokenHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(logger.info).toHaveBeenCalledWith(
      { event: 'password_reset_request', outcome: 'issued', userId: USER_ID },
      expect.any(String),
    );
  });

  it('a Google-only account gets no reset token row and a google_account line', async () => {
    const { ops } = installFakeDb(db as never, [[googleUser], []]);
    await requestPasswordReset('ada@example.com');

    expect(insertsInto(ops, passwordResetTokens)).toHaveLength(0);
    expect(logger.info).toHaveBeenCalledWith(
      { event: 'password_reset_request', outcome: 'google_account', userId: USER_ID },
      expect.any(String),
    );
  });

  it('a Google account that also has a password hash gets no reset token row', async () => {
    const { ops } = installFakeDb(db as never, [[linkedUser], []]);
    await requestPasswordReset('ada@example.com');
    expect(insertsInto(ops, passwordResetTokens)).toHaveLength(0);
  });

  it('an unknown email writes nothing and logs exactly the no_account event', async () => {
    const { ops } = installFakeDb(db as never, [[]]);
    await requestPasswordReset('nobody@example.com');

    expect(insertsInto(ops, passwordResetTokens)).toHaveLength(0);
    expect(vi.mocked(logger.info).mock.calls.map((c) => c[0])).toEqual([
      { event: 'password_reset_request', outcome: 'no_account' },
    ]);
  });

  it.each([
    ['a password account', [[user], []]],
    ['a Google account', [[googleUser], []]],
    ['an unknown email', [[]]],
  ])(
    'logs no email, token, link or fragment for %s when DEV_LOG_RESET_LINKS is off',
    async (_name, results) => {
      installFakeDb(db as never, results);
      await requestPasswordReset('ada@example.com');
      const text = logged();
      expect(text).toContain('password_reset_request');
      expect(text).not.toContain('ada@example.com');
      expect(text).not.toContain('token');
      expect(text).not.toContain('reset-password');
      expect(text).not.toContain('#');
    },
  );

  it('with DEV_LOG_RESET_LINKS on, logs a fragment link on the configured frontend origin for the token it inserted', async () => {
    devOnly.logResetLinks = true;
    mutableConfig.frontendUrl = 'https://app.example';
    const { ops } = installFakeDb(db as never, [[user], []]);
    await requestPasswordReset('ada@example.com');

    const call = vi.mocked(logger.info).mock.calls.find((c) => 'resetUrl' in (c[0] as object));
    const url = new URL((call![0] as { resetUrl: string }).resetUrl);
    expect(url.origin).toBe('https://app.example');
    expect(url.pathname).toBe('/reset-password');
    expect(url.search).toBe('');
    expect(url.hash).toMatch(/^#token=[0-9a-f]{64}$/);
    const inserted = stepArg(insertsInto(ops, passwordResetTokens)[0]!, 'values') as {
      tokenHash: string;
    };
    expect(createHash('sha256').update(url.hash.slice('#token='.length)).digest('hex')).toBe(
      inserted.tokenHash,
    );
  });

  it('with DEV_LOG_RESET_LINKS on, a Google account gets a resetNotice line, no link and no insert', async () => {
    devOnly.logResetLinks = true;
    mutableConfig.frontendUrl = 'https://app.example';
    const { ops } = installFakeDb(db as never, [[googleUser], []]);
    await requestPasswordReset('ada@example.com');

    const notices = vi
      .mocked(logger.info)
      .mock.calls.filter((c) => (c[0] as { resetNotice?: string }).resetNotice !== undefined);
    expect(notices).toHaveLength(1);
    expect(notices[0]![0]).toEqual({ resetNotice: 'google_account', userId: USER_ID });
    expect(logged()).not.toContain('resetUrl');
    expect(insertsInto(ops, passwordResetTokens)).toHaveLength(0);
  });

  it('with DEV_LOG_RESET_LINKS on, an unknown email logs neither a link nor a notice', async () => {
    devOnly.logResetLinks = true;
    mutableConfig.frontendUrl = 'https://app.example';
    installFakeDb(db as never, [[]]);
    await requestPasswordReset('nobody@example.com');
    expect(logged()).not.toContain('resetUrl');
    expect(logged()).not.toContain('resetNotice');
  });

  it('resetLinkFor puts the token in the fragment, with or without a trailing slash on the origin', () => {
    expect(resetLinkFor('https://app.example', 'ab12')).toBe(
      'https://app.example/reset-password#token=ab12',
    );
    expect(resetLinkFor('https://app.example/', 'ab12')).toBe(
      'https://app.example/reset-password#token=ab12',
    );
  });
});

describe('resetPassword', () => {
  /** Plain token read, then in the transaction: lock, consume, siblings, users (returns the row), revoke-all's lock and UPDATE. */
  const SUCCESS = [[{ userId: USER_ID }], [], [{ userId: USER_ID }], [], [{ id: USER_ID }], [], []];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reads the token plainly first and fails fast, with no hashing and no transaction, when it is not redeemable', async () => {
    const hash = vi.spyOn(bcrypt, 'hash');
    const { ops } = installFakeDb(db as never, [[]]);

    const err = await resetPassword('raw-token', 'new-password-123').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe('Invalid or expired reset token');
    expect(ops.map((op) => op.root)).toEqual(['select']);
    const { sql, params } = whereOf(ops[0], dialect);
    expect(sql).toContain('"token_hash" = $1');
    expect(sql).toContain('"used_at" is null');
    expect(sql).toContain('"expires_at" > $');
    expect(params[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).not.toHaveBeenCalled();
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('runs the plain read, then bcrypt, then the transaction: lock, consume, siblings, users, revoke-all', async () => {
    const hash = vi.spyOn(bcrypt, 'hash');
    const { ops } = installFakeDb(db as never, SUCCESS);
    // Any write through the bare pool handle (outside the transaction) must fail the test.
    vi.mocked(db.update).mockImplementation(() => {
      throw new Error('write outside the transaction');
    });

    await resetPassword('raw-token', 'new-password-123');

    expect(ops.map((o) => (o.root === 'update' ? o.steps[0]!.args[0] : o.root))).toEqual([
      'select',
      'execute',
      passwordResetTokens,
      passwordResetTokens,
      users,
      'execute',
      refreshTokens,
    ]);
    const order = (fn: unknown) => vi.mocked(fn as () => void).mock.invocationCallOrder[0]!;
    expect(order(db.select)).toBeLessThan(order(hash));
    expect(order(hash)).toBeLessThan(order(db.transaction));
    expect(db.transaction).toHaveBeenCalledTimes(1);
    const set = stepArg(ops[4]!, 'set') as { passwordHash: string };
    expect(set.passwordHash).toMatch(/^\$2[aby]\$12\$/);
    expect(stepArg(ops[6]!, 'set')).toMatchObject({ revokedReason: 'PASSWORD_RESET' });
    expect(whereOf(ops[4], dialect).params).toContain(USER_ID);
    expect(whereOf(ops[6], dialect).params).toContain(USER_ID);
  });

  it('consumes the token with a conditional UPDATE guarded by used_at IS NULL and expiry', async () => {
    const { ops } = installFakeDb(db as never, SUCCESS);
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

  it('throws the invalid-token error and writes no password when the consume loses a race', async () => {
    const { ops } = installFakeDb(db as never, [[{ userId: USER_ID }], [], []]);
    const err = await resetPassword('raw-token', 'new-password-123').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe('Invalid or expired reset token');
    expect(updatesOf(ops, users)).toHaveLength(0);
    expect(updatesOf(ops, refreshTokens)).toHaveLength(0);
  });

  it('aborts the transaction, as an internal error, when the consume returns a different user than the lock key', async () => {
    const { ops } = installFakeDb(db as never, [
      [{ userId: USER_ID }],
      [],
      [{ userId: 'someone-else' }],
    ]);

    const err = await resetPassword('raw-token', 'new-password-123').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(ValidationError);
    expect(updatesOf(ops, users)).toHaveLength(0);
    expect(updatesOf(ops, refreshTokens)).toHaveLength(0);
  });

  it('invalidates the other unused reset tokens with the same timestamp, right after the consume', async () => {
    const { ops } = installFakeDb(db as never, SUCCESS);
    await resetPassword('raw-token', 'new-password-123');

    const sibling = ops[3]!;
    expect(sibling.root).toBe('update');
    expect(sibling.steps[0]!.args[0]).toBe(passwordResetTokens);
    const { sql, params } = whereOf(sibling, dialect);
    expect(sql).toContain('"user_id" = $1');
    expect(sql).toContain('"used_at" is null');
    expect(sql).not.toContain('token_hash');
    expect(params).toContain(USER_ID);
    const consumeSet = stepArg(ops[2]!, 'set') as { usedAt: Date };
    expect(stepArg(sibling, 'set')).toEqual({ usedAt: consumeSet.usedAt });
  });

  it('writes the password only where the account has no google_id, and returns the row', async () => {
    const { ops } = installFakeDb(db as never, SUCCESS);
    await resetPassword('raw-token', 'new-password-123');

    const write = updatesOf(ops, users);
    expect(write).toHaveLength(1);
    const { sql, params } = whereOf(write[0], dialect);
    expect(sql).toContain('"id" = $');
    expect(sql).toContain('"google_id" is null');
    expect(params).toContain(USER_ID);
    expect(write[0]!.steps.some((st) => st.name === 'returning')).toBe(true);
  });

  it('refuses a Google account with the same error: commits the consume and the sibling burn, writes nothing else, logs a warn', async () => {
    const { ops } = installFakeDb(db as never, [
      [{ userId: USER_ID }],
      [],
      [{ userId: USER_ID }],
      [],
      [],
    ]);
    const err = await resetPassword('raw-token', 'new-password-123').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe('Invalid or expired reset token');
    expect(ops.map((o) => (o.root === 'update' ? o.steps[0]!.args[0] : o.root))).toEqual([
      'select',
      'execute',
      passwordResetTokens,
      passwordResetTokens,
      users,
    ]);
    // The transaction resolved (a commit); it did not throw (a rollback of the burn).
    await expect(vi.mocked(db.transaction).mock.results[0]!.value).resolves.toBe('refused_google');
    expect(logger.warn).toHaveBeenCalledWith(
      { event: 'password_reset', outcome: 'refused_google', userId: USER_ID },
      expect.any(String),
    );
  });

  it('maps a 40P01 deadlock to the invalid-token error and logs it at error with the user id', async () => {
    installFakeDb(db as never, [[{ userId: USER_ID }]]);
    vi.mocked(db.transaction).mockRejectedValue(
      Object.assign(new Error('deadlock'), { code: '40P01' }),
    );
    const err = await resetPassword('raw-token', 'new-password-123').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe('Invalid or expired reset token');
    // The user sees the same 400 as any losing redeem, so the log is the only trace of a deadlock.
    expect(logger.error).toHaveBeenCalledWith(
      { event: 'password_reset', outcome: 'deadlock', userId: USER_ID },
      'Password reset deadlocked',
    );
  });

  it.each([
    ['a non-deadlock error', 'connection lost', '08006'],
    ['a lock_timeout (55P03)', 'canceling statement due to lock timeout', '55P03'],
  ])('lets %s propagate unchanged', async (_name, message, code) => {
    installFakeDb(db as never, [[{ userId: USER_ID }]]);
    const boom = Object.assign(new Error(message), { code });
    vi.mocked(db.transaction).mockRejectedValue(boom);
    await expect(resetPassword('raw-token', 'new-password-123')).rejects.toBe(boom);
    expect(logger.error).not.toHaveBeenCalled();
  });
});
