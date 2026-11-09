import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import jwt from 'jsonwebtoken';

vi.mock('../../../../src/db/client', () => ({ db: { transaction: vi.fn(), update: vi.fn() } }));
vi.mock('../../../../src/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { config } from '../../../../src/config/index';
import { db } from '../../../../src/db/client';
import { refreshTokens } from '../../../../src/db/schema/auth';
import { logger } from '../../../../src/utils/logger';
import {
  loginOrRegisterWithGoogle,
  revokeAllUserTokens,
  revokeRefreshToken,
  rotateRefreshToken,
  signAccessToken,
  verifyAccessToken,
} from '../../../../src/modules/auth/auth.service';
import { NotImplementedError, UnauthorizedError } from '../../../../src/utils/errors';
import {
  createFakeTx,
  fakeChain,
  insertsInto,
  stepArg,
  updatesOf,
  whereOf,
} from '../../../helpers/fake-db';
import type { RecordedStep } from '../../../helpers/fake-db';

const dialect = new PgDialect();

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
  it('throws NotImplementedError when GOOGLE_CLIENT_ID is not configured', async () => {
    await expect(loginOrRegisterWithGoogle('some-id-token')).rejects.toThrow(NotImplementedError);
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
