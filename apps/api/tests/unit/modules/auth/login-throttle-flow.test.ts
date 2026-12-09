import { createHmac, hkdfSync } from 'node:crypto';
import bcrypt from 'bcrypt';
import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A current and a previous secret for the whole file, so one case can present a cookie signed
// under the previous key. Hoisted: config/index.ts reads the environment when first imported.
const SECRETS = vi.hoisted(() => {
  const secrets = {
    current: 'flow-test-current-secret-32-characters!',
    previous: 'flow-test-previous-secret-32-characters',
  };
  process.env.LOGIN_THROTTLE_SECRET = secrets.current;
  process.env.LOGIN_THROTTLE_SECRET_PREVIOUS = secrets.previous;
  return secrets;
});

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
vi.mock('google-auth-library', () => ({
  OAuth2Client: class {
    getFederatedSignonCertsAsync = vi.fn();
    verifyIdToken = vi.fn();
  },
}));
vi.mock('../../../../src/utils/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../../../../src/modules/auth/login-throttle-store', () => ({
  claimBucket: vi.fn(),
  readRejection: vi.fn(),
  refundAccount: vi.fn(),
  spendDeviceTrustGrant: vi.fn(),
}));
// The real device-cookie functions, wrapped so a case can see whether the service issued one.
vi.mock('../../../../src/modules/auth/device-cookie', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../../src/modules/auth/device-cookie')>();
  return {
    ...actual,
    issueDeviceCookie: vi.fn(actual.issueDeviceCookie),
    resignDeviceCookie: vi.fn(actual.resignDeviceCookie),
  };
});

import { db } from '../../../../src/db/client';
import { config } from '../../../../src/config/index';
import { refreshTokens } from '../../../../src/db/schema/auth';
import { deviceEnrolments } from '../../../../src/db/schema/device-enrolments';
import { logger } from '../../../../src/utils/logger';
import {
  loginUser,
  registerUser,
  resetPassword,
  rotateRefreshToken,
} from '../../../../src/modules/auth/auth.service';
import {
  issueDeviceCookie,
  resignDeviceCookie,
  verifyPresented,
} from '../../../../src/modules/auth/device-cookie';
import {
  accountKey,
  currentKid,
  deviceKey,
  previousKid,
  throttleMessage,
} from '../../../../src/modules/auth/login-throttle';
import * as store from '../../../../src/modules/auth/login-throttle-store';
import {
  LoginThrottledError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
} from '../../../../src/utils/errors';
import {
  inTransaction,
  insertsInto,
  installFakeDbTrappingPool as trapPool,
  tableOf,
} from '../../../helpers/fake-db';
import type { OpResolver } from '../../../helpers/fake-db';

const installFakeDbTrappingPool = (results: unknown[] = [], resolver?: OpResolver) =>
  trapPool(db as never, results, resolver);

const dialect = new PgDialect();

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const FAMILY_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const EMAIL = 'ada@example.com';
const OTHER_EMAIL = 'bob@example.com';
const PASSWORD = 'sentinel-password-xyz';
const HASH = '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234';
const OLD_HASH = '$2b$12$zzzzzzzzzzzzzzzzzzzzzzuABCDEFGHIJKLMNOPQRSTUVWXYZ01234';
const LONG_EMAIL = `${'a'.repeat(243)}@example.com`; // 255 characters: emailSchema would reject it
const NO_CHANGE = { set: null, expire: [] };
const SIGN_IN_CODE_HINT =
  "Signing in on a new device? Use a sign-in code from a device where you're signed in.";

const account = (overrides: Record<string, unknown> = {}) => ({
  id: USER_ID,
  email: EMAIL,
  displayName: 'Ada',
  role: 'USER',
  avatarUrl: null,
  googleId: null,
  passwordHash: HASH,
  ...overrides,
});

/** Login success queue: user read, then issueAuthResult's lock, re-read and refresh-token insert. */
const loginQueue = (row = account(), fresh = row) => [[row], [], [fresh], []];
/** Rotation success queue: plain read, lock, conditional UPDATE, user read, refresh-token insert. */
const rotationQueue = (user = account()) => [
  [{ userId: USER_ID }],
  [],
  [{ userId: USER_ID, familyId: FAMILY_ID }],
  [user],
  [],
];
/** Reset queue: plain read, lock, consume, siblings, users UPDATE (the argument), revoke-all lock and UPDATE. */
const resetQueue = (users: unknown[]) => [
  [{ userId: USER_ID }],
  [],
  [{ userId: USER_ID }],
  [],
  users,
  [],
  [],
];

const calls = (fn: unknown) => vi.mocked(fn as (...a: unknown[]) => unknown).mock.calls;
const jar = (c: { name: string; value: string }) => ({ [c.name]: c.value });

function loggedValues(): string {
  return JSON.stringify([
    vi.mocked(logger.info).mock.calls,
    vi.mocked(logger.warn).mock.calls,
    vi.mocked(logger.error).mock.calls,
  ]);
}

/** Every store call, with whether a transaction callback was running when it was made. */
let storeCalls: Array<{ fn: string; args: unknown[]; inside: boolean }>;

function allowStore(): void {
  const record = (fn: string, args: unknown[]) => {
    storeCalls.push({ fn, args, inside: inTransaction() });
    if (inTransaction()) throw new Error(`${fn} called inside a transaction callback`);
  };
  vi.mocked(store.claimBucket).mockImplementation(async (...args) => {
    record('claimBucket', args);
    return 1;
  });
  vi.mocked(store.readRejection).mockImplementation(async (...args) => {
    record('readRejection', args);
    return { locked: false, retryAfterSeconds: 1 };
  });
  vi.mocked(store.refundAccount).mockImplementation(async (...args) => {
    record('refundAccount', args);
    return true;
  });
  vi.mocked(store.spendDeviceTrustGrant).mockImplementation(async (...args) => {
    record('spendDeviceTrustGrant', args);
    return true;
  });
}

beforeEach(() => {
  storeCalls = [];
  allowStore();
  vi.spyOn(bcrypt, 'compare').mockImplementation((async () => true) as never);
  vi.spyOn(bcrypt, 'hash').mockImplementation((async () => HASH) as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.restoreAllMocks();
});

async function thrown(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (e: unknown) => e,
  );
}

/** A cookie for `email` and `hash` signed by the real functions, as a presented jar. */
const trustedJar = (email = EMAIL, hash = HASH) => {
  const issued = issueDeviceCookie(email, hash, new Date());
  vi.mocked(issueDeviceCookie).mockClear();
  return { issued, presented: jar(issued) };
};

describe('login: the claim comes before bcrypt (F1-F4, F8, F10)', () => {
  it('F1: a throttled account gets LoginThrottledError with the wait, and bcrypt never runs', async () => {
    vi.mocked(store.claimBucket).mockResolvedValue(null);
    vi.mocked(store.readRejection).mockResolvedValue({ locked: false, retryAfterSeconds: 90 });
    installFakeDbTrappingPool([[account()]]);

    const err = await thrown(loginUser({ email: EMAIL, password: PASSWORD }));

    expect(err).toBeInstanceOf(LoginThrottledError);
    expect((err as LoginThrottledError).retryAfterSeconds).toBe(90);
    expect((err as LoginThrottledError).message).toBe(throttleMessage(90));
    expect((err as LoginThrottledError).details).toEqual({
      retryAfterSeconds: 90,
      scope: 'account',
    });
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(calls(store.claimBucket)).toEqual([[accountKey(EMAIL), false]]);
    expect(calls(store.readRejection)).toEqual([[accountKey(EMAIL)]]);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('F2: the throttle error is deep-equal for an unknown email and a real one', async () => {
    vi.mocked(store.claimBucket).mockResolvedValue(null);
    vi.mocked(store.readRejection).mockResolvedValue({ locked: false, retryAfterSeconds: 90 });

    installFakeDbTrappingPool([[account()]]);
    const real = (await thrown(
      loginUser({ email: EMAIL, password: PASSWORD }),
    )) as LoginThrottledError;
    installFakeDbTrappingPool([[]]);
    const unknown = (await thrown(
      loginUser({ email: 'nobody@example.com', password: PASSWORD }),
    )) as LoginThrottledError;

    const shape = (e: LoginThrottledError) => ({
      name: e.name,
      message: e.message,
      statusCode: e.statusCode,
      code: e.code,
      details: e.details,
      retryAfterSeconds: e.retryAfterSeconds,
    });
    expect(real).toBeInstanceOf(LoginThrottledError);
    expect(shape(unknown)).toEqual(shape(real));
    expect(bcrypt.compare).not.toHaveBeenCalled();
  });

  it('F2b: with config.supportContact set, the 429s for an unknown and a real email stay deep-equal and carry it, for both bucket kinds', async () => {
    const contact = config as { supportContact?: string };
    contact.supportContact = 'help@the-drop.example';
    try {
      vi.mocked(store.claimBucket).mockResolvedValue(null);
      vi.mocked(store.readRejection).mockResolvedValue({ locked: false, retryAfterSeconds: 90 });

      installFakeDbTrappingPool([[account()]]);
      const real = (await thrown(
        loginUser({ email: EMAIL, password: PASSWORD }),
      )) as LoginThrottledError;
      installFakeDbTrappingPool([[]]);
      const unknown = (await thrown(
        loginUser({ email: 'nobody@example.com', password: PASSWORD }),
      )) as LoginThrottledError;
      const { presented } = trustedJar();
      installFakeDbTrappingPool([[account()]]);
      const device = (await thrown(
        loginUser({ email: EMAIL, password: PASSWORD }, presented),
      )) as LoginThrottledError;

      const expected = {
        retryAfterSeconds: 90,
        scope: 'account',
        supportContact: 'help@the-drop.example',
      };
      expect(real.details).toEqual(expected);
      expect(unknown.details).toEqual(expected);
      expect(device.details).toEqual(expected);
      expect(unknown.message).toBe(real.message);
      expect(real.message).toContain('Use a sign-in code from a device where you');
    } finally {
      contact.supportContact = undefined;
    }
  });

  it('F2b: without it the key is absent, not undefined', async () => {
    vi.mocked(store.claimBucket).mockResolvedValue(null);
    vi.mocked(store.readRejection).mockResolvedValue({ locked: false, retryAfterSeconds: 90 });
    installFakeDbTrappingPool([[account()]]);

    const err = (await thrown(
      loginUser({ email: EMAIL, password: PASSWORD }),
    )) as LoginThrottledError;

    expect(Object.keys(err.details as object).sort()).toEqual(['retryAfterSeconds', 'scope']);
  });

  it('F3: a device bucket in backoff gives a 429 and the account bucket is never claimed', async () => {
    const { issued, presented } = trustedJar();
    const key = deviceKey(issued.nonce, currentKid());
    vi.mocked(store.claimBucket).mockResolvedValue(null);
    vi.mocked(store.readRejection).mockResolvedValue({ locked: false, retryAfterSeconds: 45 });
    installFakeDbTrappingPool([[account()]]);

    const err = await thrown(loginUser({ email: EMAIL, password: PASSWORD }, presented));

    expect(err).toBeInstanceOf(LoginThrottledError);
    expect((err as LoginThrottledError).retryAfterSeconds).toBe(45);
    expect(calls(store.claimBucket)).toEqual([[key, true]]);
    expect(calls(store.readRejection)).toEqual([[key]]);
    expect(bcrypt.compare).not.toHaveBeenCalled();
  });

  it('F4: a locked device bucket falls back to claiming the account bucket', async () => {
    const { issued, presented } = trustedJar();
    vi.mocked(store.claimBucket).mockResolvedValueOnce(null).mockResolvedValueOnce(3);
    vi.mocked(store.readRejection).mockResolvedValue({ locked: true, retryAfterSeconds: 1 });
    installFakeDbTrappingPool(loginQueue());

    const result = await loginUser({ email: EMAIL, password: PASSWORD }, presented);

    expect(calls(store.claimBucket)).toEqual([
      [deviceKey(issued.nonce, currentKid()), true],
      [accountKey(EMAIL), false],
    ]);
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      { event: 'login_throttle', outcome: 'device_locked' },
      expect.any(String),
    );
    expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    // The account bucket was claimed, so a correct password refunds it.
    expect(calls(store.refundAccount)).toEqual([[accountKey(EMAIL)]]);
  });

  it('F8: a claim error is a 503 and bcrypt never runs', async () => {
    vi.mocked(store.claimBucket).mockRejectedValue(new Error('connection refused'));
    installFakeDbTrappingPool([[account()]]);

    const err = await thrown(loginUser({ email: EMAIL, password: PASSWORD }));

    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(bcrypt.compare).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'login_throttle', outcome: 'store_error' }),
      expect.any(String),
    );
  });

  it('F8: a rejection-read error is a 503 too', async () => {
    vi.mocked(store.claimBucket).mockResolvedValue(null);
    vi.mocked(store.readRejection).mockRejectedValue(new Error('connection refused'));
    installFakeDbTrappingPool([[account()]]);

    expect(await thrown(loginUser({ email: EMAIL, password: PASSWORD }))).toBeInstanceOf(
      ServiceUnavailableError,
    );
    expect(bcrypt.compare).not.toHaveBeenCalled();
  });

  it('F10: the wait the rejection read reports is the wait the 429 carries (1 second for a no-row read)', async () => {
    vi.mocked(store.claimBucket).mockResolvedValue(null);
    // Not the mock's default, so a service that ignores the read can't pass.
    vi.mocked(store.readRejection).mockResolvedValue({ locked: false, retryAfterSeconds: 37 });
    installFakeDbTrappingPool([[account()]]);

    const err = (await thrown(
      loginUser({ email: EMAIL, password: PASSWORD }),
    )) as LoginThrottledError;

    expect(err).toBeInstanceOf(LoginThrottledError);
    expect(err.retryAfterSeconds).toBe(37);
    expect(err.message).toBe(
      `Too many sign-in attempts. Try again in 37 seconds. ${SIGN_IN_CODE_HINT}`,
    );

    // The store's no-row answer is 1 second (PG 9); the service passes it on as it is.
    vi.mocked(store.readRejection).mockResolvedValue({ locked: false, retryAfterSeconds: 1 });
    installFakeDbTrappingPool([[account()]]);
    const one = (await thrown(
      loginUser({ email: EMAIL, password: PASSWORD }),
    )) as LoginThrottledError;
    expect(one.retryAfterSeconds).toBe(1);
    expect(one.message).toBe(
      `Too many sign-in attempts. Try again in 1 second. ${SIGN_IN_CODE_HINT}`,
    );
  });
});

describe('login: the outcome (F5-F7, F9, F11, F21)', () => {
  it('F5: an untrusted success refunds the claimed account key once, after the session is issued', async () => {
    const order: string[] = [];
    const resolver: OpResolver = (op) => {
      if (op.root === 'insert') order.push('session insert');
      return undefined;
    };
    installFakeDbTrappingPool(loginQueue(), resolver);
    vi.mocked(store.refundAccount).mockImplementation(async () => {
      order.push('refund');
      return true;
    });

    const result = await loginUser({ email: EMAIL, password: PASSWORD });

    expect(calls(store.claimBucket)).toEqual([[accountKey(EMAIL), false]]);
    expect(calls(store.refundAccount)).toEqual([[accountKey(EMAIL)]]);
    expect(order).toEqual(['session insert', 'refund']);
    expect(result.device.set?.name).toMatch(/^dt_[0-9a-f]{16}$/);
  });

  it('F6: a trusted success claims the device bucket, refunds nothing and issues a new nonce', async () => {
    const { issued, presented } = trustedJar();
    installFakeDbTrappingPool(loginQueue());

    const result = await loginUser({ email: EMAIL, password: PASSWORD }, presented);

    expect(calls(store.claimBucket)).toEqual([[deviceKey(issued.nonce, currentKid()), true]]);
    expect(store.refundAccount).not.toHaveBeenCalled();
    const fresh = verifyPresented(jar(result.device.set!), EMAIL, HASH, new Date());
    expect(fresh).not.toBeNull();
    expect(fresh?.nonce).not.toBe(issued.nonce);
  });

  it('F7: a wrong password refunds nothing and gives the same 401, for a real and an unknown email', async () => {
    vi.mocked(bcrypt.compare).mockImplementation((async () => false) as never);
    installFakeDbTrappingPool([[account()]]);
    const wrong = (await thrown(
      loginUser({ email: EMAIL, password: PASSWORD }),
    )) as UnauthorizedError;
    installFakeDbTrappingPool([[]]);
    const unknown = (await thrown(
      loginUser({ email: EMAIL, password: PASSWORD }),
    )) as UnauthorizedError;
    installFakeDbTrappingPool([[account({ passwordHash: null })]]);
    const noPassword = (await thrown(
      loginUser({ email: EMAIL, password: PASSWORD }),
    )) as UnauthorizedError;

    for (const err of [wrong, unknown, noPassword]) {
      expect(err).toBeInstanceOf(UnauthorizedError);
      expect(err.message).toBe('Invalid email or password');
    }
    expect(store.refundAccount).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith(
      { event: 'login', outcome: 'failed', bucket: 'account' },
      expect.any(String),
    );
  });

  it('F9: a refund error does not fail the login, and is logged', async () => {
    installFakeDbTrappingPool(loginQueue());
    vi.mocked(store.refundAccount).mockRejectedValue(new Error('connection reset'));

    const result = await loginUser({ email: EMAIL, password: PASSWORD });

    expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    expect(logger.warn).toHaveBeenCalledWith(
      { event: 'login_throttle', outcome: 'refund_failed' },
      expect.any(String),
    );
  });

  it.each([
    ['the password hash changed (a reset won the race)', account({ passwordHash: OLD_HASH })],
    ['the password was removed', account({ passwordHash: null })],
  ])(
    'F11: a refused session issue (%s) is a 401 with no refund and no cookie',
    async (_n, fresh) => {
      const { ops } = installFakeDbTrappingPool(loginQueue(account(), fresh));

      const err = await thrown(loginUser({ email: EMAIL, password: PASSWORD }));

      expect(err).toBeInstanceOf(UnauthorizedError);
      expect(insertsInto(ops, refreshTokens)).toHaveLength(0);
      expect(store.refundAccount).not.toHaveBeenCalled();
      expect(issueDeviceCookie).not.toHaveBeenCalled();
    },
  );

  it('F21: the victim succeeding refunds one claim and nothing else, so the backoff survives', async () => {
    installFakeDbTrappingPool(loginQueue());

    await loginUser({ email: EMAIL, password: PASSWORD });

    expect(storeCalls.map((c) => c.fn)).toEqual(['claimBucket', 'refundAccount']);
  });
});

describe('F12: no store call runs inside a transaction callback', () => {
  it('across login, register, refresh and reset', async () => {
    installFakeDbTrappingPool(loginQueue());
    await loginUser({ email: EMAIL, password: PASSWORD });
    installFakeDbTrappingPool([[], [account()], [], [account()], []]);
    await registerUser({ email: EMAIL, password: PASSWORD, displayName: 'Ada' });
    installFakeDbTrappingPool(rotationQueue());
    await rotateRefreshToken('raw');
    installFakeDbTrappingPool(resetQueue([{ id: USER_ID, email: EMAIL }]));
    await resetPassword('raw-token', 'new-password-123');

    // login: claim + refund; refresh: grant. Register and reset make none.
    expect(storeCalls.map((c) => c.fn)).toEqual([
      'claimBucket',
      'refundAccount',
      'spendDeviceTrustGrant',
    ]);
    expect(storeCalls.every((c) => !c.inside)).toBe(true);
  });
});

describe('register and reset', () => {
  it('F13: register issues a fresh cookie bound to the new hash, with no claim', async () => {
    installFakeDbTrappingPool([[], [account()], [], [account()], []]);

    const result = await registerUser({ email: EMAIL, password: PASSWORD, displayName: 'Ada' });

    expect(storeCalls).toEqual([]);
    expect(verifyPresented(jar(result.device.set!), EMAIL, HASH, new Date())).not.toBeNull();
  });

  it('F19: a reset issues a cookie that verifies against the new hash and not the old one, with no store call', async () => {
    installFakeDbTrappingPool(resetQueue([{ id: USER_ID, email: EMAIL }]));

    const { device } = await resetPassword('raw-token', 'new-password-123');

    expect(storeCalls).toEqual([]);
    expect(verifyPresented(jar(device.set!), EMAIL, HASH, new Date())).not.toBeNull();
    expect(verifyPresented(jar(device.set!), EMAIL, OLD_HASH, new Date())).toBeNull();
  });

  it('F19b: the reset transaction runs no op that names device_enrolments', async () => {
    const { ops } = installFakeDbTrappingPool(resetQueue([{ id: USER_ID, email: EMAIL }]));

    await resetPassword('raw-token', 'new-password-123');

    expect(ops.length).toBeGreaterThan(5);
    const names = (op: (typeof ops)[number]) =>
      tableOf(op) === deviceEnrolments ||
      op.steps.some((step) =>
        step.args.some(
          (arg) =>
            typeof arg === 'object' &&
            arg !== null &&
            'queryChunks' in arg &&
            dialect.sqlToQuery(arg as never).sql.includes('device_enrolments'),
        ),
      );
    expect(ops.filter(names)).toEqual([]);
  });

  it('F20: a refused Google reset issues no cookie and throws the usual error', async () => {
    installFakeDbTrappingPool(resetQueue([]));

    const err = await thrown(resetPassword('raw-token', 'new-password-123'));

    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe('Invalid or expired reset token');
    expect(issueDeviceCookie).not.toHaveBeenCalled();
  });

  it("a reset replaces this email's old cookie under the same name instead of counting it", async () => {
    installFakeDbTrappingPool(resetQueue([{ id: USER_ID, email: EMAIL }]));
    const { issued } = trustedJar(EMAIL, OLD_HASH);

    const { device } = await resetPassword('raw-token', 'new-password-123', jar(issued));

    expect(device.set?.name).toBe(issued.name);
    expect(device.expire).toEqual([]);
  });
});

describe('F14-F18: /refresh', () => {
  it('F14: a valid cookie is re-signed with the same nonce and no grant is spent', async () => {
    const { issued, presented } = trustedJar();
    installFakeDbTrappingPool(rotationQueue());

    const result = await rotateRefreshToken('raw', presented);

    expect(store.spendDeviceTrustGrant).not.toHaveBeenCalled();
    expect(issueDeviceCookie).not.toHaveBeenCalled();
    expect(resignDeviceCookie).toHaveBeenCalledTimes(1);
    expect(verifyPresented(jar(result.device.set!), EMAIL, HASH, new Date())?.nonce).toBe(
      issued.nonce,
    );
  });

  it('F15: without a valid cookie one grant is spent and the cookie comes only if granted', async () => {
    installFakeDbTrappingPool(rotationQueue());
    const granted = await rotateRefreshToken('raw');
    expect(calls(store.spendDeviceTrustGrant)).toEqual([[USER_ID]]);
    expect(verifyPresented(jar(granted.device.set!), EMAIL, HASH, new Date())).not.toBeNull();

    vi.mocked(store.spendDeviceTrustGrant).mockClear();
    vi.mocked(store.spendDeviceTrustGrant).mockResolvedValue(false);
    installFakeDbTrappingPool(rotationQueue());
    const refused = await rotateRefreshToken('raw');
    expect(calls(store.spendDeviceTrustGrant)).toEqual([[USER_ID]]);
    expect(refused.device).toEqual(NO_CHANGE);
    expect(refused.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    expect(logger.info).toHaveBeenCalledWith(
      { event: 'device_trust', outcome: 'grant_refused' },
      expect.any(String),
    );
  });

  it('F16: a grant that throws leaves the refresh successful, with no cookie and a log line', async () => {
    vi.mocked(store.spendDeviceTrustGrant).mockRejectedValue(new Error('connection reset'));
    installFakeDbTrappingPool(rotationQueue());

    const result = await rotateRefreshToken('raw');

    expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    expect(result.device).toEqual(NO_CHANGE);
    expect(logger.warn).toHaveBeenCalledWith(
      { event: 'device_trust', outcome: 'failed' },
      expect.any(String),
    );
  });

  it('F16 (W2b): a grant that never settles is cut off at 2 s, with no cookie and a log line', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.mocked(store.spendDeviceTrustGrant).mockImplementation(
      () => new Promise<boolean>(() => undefined),
    );
    installFakeDbTrappingPool(rotationQueue());

    let settled = false;
    const pending = rotateRefreshToken('raw').then((r) => {
      settled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(1900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBe(true);
    const result = await pending;

    expect(result.device).toEqual(NO_CHANGE);
    expect(logger.warn).toHaveBeenCalledWith(
      { event: 'device_trust', outcome: 'failed' },
      expect.any(String),
    );
  });

  it('F17: a Google-only user gets no grant and no cookie', async () => {
    installFakeDbTrappingPool(rotationQueue(account({ passwordHash: null, googleId: 'g-1' })));

    const result = await rotateRefreshToken('raw');

    expect(store.spendDeviceTrustGrant).not.toHaveBeenCalled();
    expect(result.device).toEqual(NO_CHANGE);
  });

  const tokenRow = (reason: string | null, ageS: number | null) => ({
    userId: USER_ID,
    familyId: FAMILY_ID,
    revokedAt: ageS === null ? null : new Date(Date.now() - ageS * 1000),
    revokedReason: reason,
    expiresAt: new Date(Date.now() + 60_000),
  });

  it.each([
    ['invalid (unknown token)', [[]], 'Invalid refresh token', undefined],
    [
      'expired',
      [[tokenRow(null, null)], [], [], [tokenRow(null, null)]],
      'Refresh token expired',
      undefined,
    ],
    [
      'superseded',
      [[tokenRow(null, null)], [], [], [tokenRow('ROTATED', 5)], [{ id: 'live-row' }]],
      'Refresh token already rotated',
      { reason: 'ROTATED_RECENTLY' },
    ],
    [
      'ended',
      [[tokenRow(null, null)], [], [], [tokenRow('LOGOUT', 5)]],
      'Session ended',
      undefined,
    ],
    [
      'reuse',
      [[tokenRow(null, null)], [], [], [tokenRow('ROTATED', 600)], [], []],
      'Invalid refresh token',
      undefined,
    ],
  ])(
    "F18: %s gives today's 401, no grant and no cookie",
    async (_name, queue, message, details) => {
      const { presented } = trustedJar();
      installFakeDbTrappingPool(queue as unknown[]);

      const err = (await thrown(rotateRefreshToken('raw', presented))) as UnauthorizedError;

      expect(err).toBeInstanceOf(UnauthorizedError);
      expect(err.message).toBe(message);
      expect(err.details).toEqual(details);
      expect(store.spendDeviceTrustGrant).not.toHaveBeenCalled();
      expect(issueDeviceCookie).not.toHaveBeenCalled();
      expect(resignDeviceCookie).not.toHaveBeenCalled();
    },
  );
});

describe('W1(a): the service checks the cookie, not just its shape', () => {
  /** Four values under this email's cookie name that are well-formed and must still be refused. */
  function badCookies(): Array<{ presented: Record<string, string>; nonce: string }> {
    const good = issueDeviceCookie(EMAIL, HASH, new Date());
    const parts = good.value.split('.');
    const flip = (s: string) => s.slice(0, -1) + (s.endsWith('a') ? 'b' : 'a');
    const withPart = (i: number, v: string) => parts.map((p, j) => (j === i ? v : p)).join('.');
    const stale = issueDeviceCookie(EMAIL, OLD_HASH, new Date());
    const theirs = issueDeviceCookie(OTHER_EMAIL, HASH, new Date());
    return [
      // a tampered MAC
      { presented: { [good.name]: withPart(4, flip(parts[4] as string)) }, nonce: good.nonce },
      // a cookie bound to the old password hash
      { presented: { [good.name]: stale.value }, nonce: stale.nonce },
      // an unknown kid
      { presented: { [good.name]: withPart(1, 'deadbeef') }, nonce: good.nonce },
      // another email's valid cookie renamed to this email's cookie name
      { presented: { [good.name]: theirs.value }, nonce: theirs.nonce },
    ];
  }

  it.each([0, 1, 2, 3])('login with bad cookie #%i claims the ACCOUNT key', async (i) => {
    installFakeDbTrappingPool(loginQueue());

    await loginUser({ email: EMAIL, password: PASSWORD }, badCookies()[i]!.presented);

    expect(calls(store.claimBucket)).toEqual([[accountKey(EMAIL), false]]);
  });

  it.each([0, 1, 2, 3])(
    'refresh with bad cookie #%i spends a grant and mints a different nonce',
    async (i) => {
      const { presented, nonce } = badCookies()[i]!;
      installFakeDbTrappingPool(rotationQueue());

      const result = await rotateRefreshToken('raw', presented);

      expect(calls(store.spendDeviceTrustGrant)).toEqual([[USER_ID]]);
      expect(resignDeviceCookie).not.toHaveBeenCalled();
      const fresh = verifyPresented(jar(result.device.set!), EMAIL, HASH, new Date());
      expect(fresh).not.toBeNull();
      expect(fresh?.nonce).not.toBe(nonce);
    },
  );
});

describe('fold-in 7: the device bucket is keyed under the cookie kid', () => {
  // Built independently of the module under test: HKDF-SHA256 with the same labels, from the
  // previous secret, so a cookie signed "before the rotation" can be presented.
  const derive = (secret: string, label: string, length: number) =>
    Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(secret),
        Buffer.alloc(0),
        `the-drop/login-throttle/${label}`,
        length,
      ),
    );

  it('a cookie under the previous kid claims deviceKey(nonce, previous kid)', async () => {
    const prev = SECRETS.previous;
    const kid = derive(prev, 'kid/v1', 4).toString('hex');
    expect(previousKid()).toBe(kid);
    const nonce = 'AAAAAAAAAAAAAAAAAAAAAA';
    const iat = String(Math.floor(Date.now() / 1000));
    const deviceMacKey = derive(prev, 'device/v1', 32);
    const name = `dt_${createHmac('sha256', deviceMacKey).update(`name|${EMAIL}`).digest('hex').slice(0, 16)}`;
    const mac = createHmac('sha256', deviceMacKey)
      .update(`v1|${kid}|${EMAIL}|${nonce}|${iat}|${HASH}`)
      .digest('hex');
    installFakeDbTrappingPool(loginQueue());

    await loginUser(
      { email: EMAIL, password: PASSWORD },
      { [name]: `v1.${kid}.${nonce}.${iat}.${mac}` },
    );

    const expected = createHmac('sha256', derive(prev, 'bucket/v1', 32))
      .update(`d|${nonce}`)
      .digest('hex');
    expect(calls(store.claimBucket)).toEqual([[expected, true]]);
    expect(expected).not.toBe(deviceKey(nonce, currentKid()));
  });
});

describe('W2(a): a committed success is never turned into an error by the cookie step', () => {
  const expectNoCookieAndLogged = (device: { set: unknown; expire: string[] }) => {
    expect(device).toEqual(NO_CHANGE);
    expect(logger.warn).toHaveBeenCalledWith(
      { event: 'device_trust', outcome: 'failed' },
      expect.any(String),
    );
  };

  it('login, for a stored email emailSchema would reject', async () => {
    installFakeDbTrappingPool(loginQueue(account(), account({ email: LONG_EMAIL })));
    const result = await loginUser({ email: EMAIL, password: PASSWORD });
    expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    expectNoCookieAndLogged(result.device);
  });

  it('register', async () => {
    const created = account({ email: LONG_EMAIL });
    installFakeDbTrappingPool([[], [created], [], [created], []]);
    const result = await registerUser({ email: EMAIL, password: PASSWORD, displayName: 'Ada' });
    expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    expectNoCookieAndLogged(result.device);
  });

  it('reset', async () => {
    installFakeDbTrappingPool(resetQueue([{ id: USER_ID, email: LONG_EMAIL }]));
    const { device } = await resetPassword('raw-token', 'new-password-123');
    expectNoCookieAndLogged(device);
  });

  it('refresh', async () => {
    installFakeDbTrappingPool(rotationQueue(account({ email: LONG_EMAIL })));
    const result = await rotateRefreshToken('raw');
    expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    expectNoCookieAndLogged(result.device);
  });

  it('accountKey still throws before the claim: an unnormalised email is a 503 and no claim', async () => {
    installFakeDbTrappingPool([[account()]]);
    const err = await thrown(loginUser({ email: 'Ada@Example.com', password: PASSWORD }));
    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(store.claimBucket).not.toHaveBeenCalled();
    expect(bcrypt.compare).not.toHaveBeenCalled();
  });
});

describe('W2(b): the login refund has a time limit', () => {
  it('a refund that never settles is cut off at 2 s, and the login still succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.mocked(store.refundAccount).mockImplementation(() => new Promise<boolean>(() => undefined));
    installFakeDbTrappingPool(loginQueue());

    let settled = false;
    const pending = loginUser({ email: EMAIL, password: PASSWORD }).then((r) => {
      settled = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(1900);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(settled).toBe(true);
    const result = await pending;

    expect(result.refreshToken).toMatch(/^[0-9a-f]{128}$/);
    expect(logger.warn).toHaveBeenCalledWith(
      { event: 'login_throttle', outcome: 'refund_failed' },
      expect.any(String),
    );
  });
});

describe('F22: log hygiene', () => {
  it('never logs the email, password, cookie values or nonces', async () => {
    const SENTINEL_EMAIL = 'sentinel-user@example.com';
    const { issued, presented } = trustedJar(SENTINEL_EMAIL, HASH);
    const row = account({ email: SENTINEL_EMAIL });

    // device-locked fallback with a success, a wrong password, a throttle, store errors, grant errors
    vi.mocked(store.claimBucket).mockResolvedValueOnce(null).mockResolvedValue(2);
    vi.mocked(store.readRejection).mockResolvedValue({ locked: true, retryAfterSeconds: 7 });
    installFakeDbTrappingPool(loginQueue(row));
    await loginUser({ email: SENTINEL_EMAIL, password: PASSWORD }, presented);

    vi.mocked(bcrypt.compare).mockImplementation((async () => false) as never);
    installFakeDbTrappingPool([[row]]);
    await thrown(loginUser({ email: SENTINEL_EMAIL, password: PASSWORD }));

    vi.mocked(store.claimBucket).mockResolvedValue(null);
    vi.mocked(store.readRejection).mockResolvedValue({ locked: false, retryAfterSeconds: 7 });
    installFakeDbTrappingPool([[row]]);
    await thrown(loginUser({ email: SENTINEL_EMAIL, password: PASSWORD }));

    // A driver error carries its statement's parameters as enumerable fields, like this.
    vi.mocked(store.claimBucket).mockRejectedValue(
      Object.assign(new Error('boom'), { params: [SENTINEL_EMAIL, PASSWORD] }),
    );
    installFakeDbTrappingPool([[row]]);
    await thrown(loginUser({ email: SENTINEL_EMAIL, password: PASSWORD }));

    vi.mocked(store.spendDeviceTrustGrant).mockRejectedValue(
      Object.assign(new Error('boom'), { params: [SENTINEL_EMAIL] }),
    );
    installFakeDbTrappingPool(rotationQueue(row));
    await rotateRefreshToken('raw', presented);
    installFakeDbTrappingPool(rotationQueue(row));
    await rotateRefreshToken('raw');

    const logged = loggedValues();
    expect(logged).not.toBe('[[],[],[]]');
    for (const secret of [SENTINEL_EMAIL, PASSWORD, issued.nonce, issued.value, issued.name]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe('store_error logs a safe class when there is no SQLSTATE', () => {
  const errorLine = () =>
    vi
      .mocked(logger.error)
      .mock.calls.map((c) => c[0] as Record<string, unknown>)
      .find((l) => l.outcome === 'store_error');

  /** What drizzle really throws: DrizzleQueryError (name "Error", no code) around the driver error. */
  const drizzle = (cause: Error) =>
    new DrizzleQueryError('select 1 from t where email = $1 and pw = $2', [EMAIL, PASSWORD], cause);

  async function fail(err: Error) {
    vi.mocked(store.claimBucket).mockRejectedValue(err);
    installFakeDbTrappingPool([[account()]]);
    await thrown(loginUser({ email: EMAIL, password: PASSWORD }));
  }

  it('a Node system code on the cause is logged, never the message or the params', async () => {
    await fail(
      drizzle(Object.assign(new Error(`connect refused for ${EMAIL}`), { code: 'ECONNREFUSED' })),
    );
    expect(errorLine()).toMatchObject({
      event: 'login_throttle',
      outcome: 'store_error',
      errorClass: 'ECONNREFUSED',
    });
    const logged = loggedValues();
    expect(logged).not.toContain(EMAIL);
    expect(logged).not.toContain(PASSWORD);
  });

  it('without a usable code the innermost error name is logged', async () => {
    await fail(
      drizzle(
        Object.assign(new TypeError('secret detail'), { code: 'not a short upper-case code' }),
      ),
    );
    expect(errorLine()).toMatchObject({ errorClass: 'TypeError' });
    expect(loggedValues()).not.toContain('secret detail');
    expect(loggedValues()).not.toContain('not a short');
  });

  it('a bare error with a code still works, and a cause cycle terminates', async () => {
    await fail(Object.assign(new Error('x'), { code: 'ETIMEDOUT' }));
    expect(errorLine()).toMatchObject({ errorClass: 'ETIMEDOUT' });

    const a = new RangeError('a');
    const b = new Error('b', { cause: a });
    (a as { cause?: unknown }).cause = b;
    vi.mocked(logger.error).mockClear();
    await fail(a);
    expect(errorLine()?.errorClass).toMatch(/^(RangeError|Error)$/);
  });
});
