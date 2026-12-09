import { createHmac, hkdfSync } from 'node:crypto';
import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A current and a previous secret, so E14 can present a cookie under the previous key's name.
// Hoisted: config/index.ts reads the environment when first imported.
const SECRETS = vi.hoisted(() => {
  const secrets = {
    current: 'enrol-test-current-secret-32-characters!',
    previous: 'enrol-test-previous-secret-32-characters',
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
// The real grant builder, and spies for everything that runs on the pool.
vi.mock('../../../../src/modules/auth/login-throttle-store', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../../src/modules/auth/login-throttle-store')>();
  return {
    ...actual,
    claimBucket: vi.fn(),
    readRejection: vi.fn(),
    refundAccount: vi.fn(),
    spendDeviceTrustGrant: vi.fn(),
  };
});
// A fixed code, so a case can look for it (and its hash) in every recorded op and log line.
vi.mock('../../../../src/modules/auth/sign-in-code', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/modules/auth/sign-in-code')>();
  return { ...actual, generateSignInCode: vi.fn(() => 'ABCDEFGHJK') };
});

import { db } from '../../../../src/db/client';
import { config } from '../../../../src/config/index';
import { adminAuditLog } from '../../../../src/db/schema/admin';
import { hashToken } from '../../../../src/modules/auth/auth.service';
import { createSignInLink } from '../../../../src/modules/admin/admin-user.service';
import {
  createEnrolment,
  redeemEnrolment,
} from '../../../../src/modules/auth/device-enrolment.service';
import { generateSignInCode } from '../../../../src/modules/auth/sign-in-code';
import { verifyPresented, issueDeviceCookie } from '../../../../src/modules/auth/device-cookie';
import {
  currentKid,
  enrolmentCodeHash,
  previousKid,
} from '../../../../src/modules/auth/login-throttle';
import * as store from '../../../../src/modules/auth/login-throttle-store';
import { logger } from '../../../../src/utils/logger';
import {
  ForbiddenError,
  NotFoundError,
  NotImplementedError,
  RateLimitedError,
  ServiceUnavailableError,
  UnauthorizedError,
  ValidationError,
  ConflictError,
} from '../../../../src/utils/errors';
import {
  inTransaction,
  insertsInto,
  installFakeDbTrappingPool as trapPool,
} from '../../../helpers/fake-db';
import type { OpResolver, RecordedOp } from '../../../helpers/fake-db';

const installFakeDbTrappingPool = (results: unknown[] = [], resolver?: OpResolver) =>
  trapPool(db as never, results, resolver);

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const ADMIN_ID = '99999999-9999-4999-8999-999999999999';
const EMAIL = 'ada@example.com';
const HASH = '$2b$12$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234';
const OTHER_HASH = '$2b$12$zzzzzzzzzzzzzzzzzzzzzzuABCDEFGHIJKLMNOPQRSTUVWXYZ01234';
const CODE = 'ABCDEFGHJK';
const DISPLAY = 'ABCDE-FGHJK';
const RAW_TOKEN = 'sentinel-refresh-token-value-0123456789abcdef';
const EXPIRES = new Date('2026-12-08T22:00:00.000Z');

const SELF = { issuedBy: 'self', userId: USER_ID, rawRefreshToken: RAW_TOKEN } as const;
const ADMIN = { issuedBy: 'admin', userId: USER_ID, adminId: ADMIN_ID } as const;

const dialect = new PgDialect();

/** A recorded argument as text: SQL objects through the dialect, everything else as safe JSON. */
function argText(arg: unknown): string {
  if (typeof arg === 'object' && arg !== null && 'queryChunks' in arg) {
    const q = dialect.sqlToQuery(arg as never);
    return JSON.stringify({ sql: q.sql, params: q.params });
  }
  const seen = new WeakSet<object>();
  return JSON.stringify(arg, (_k, v: unknown) => {
    if (typeof v === 'object' && v !== null) {
      if (seen.has(v)) return '[circular]';
      seen.add(v);
    }
    return v;
  });
}

/** Everything an op carries to the database, except the table object that names an insert. */
function opText(op: RecordedOp): string {
  return op.steps
    .map((step, i) => (op.root !== 'execute' && i === 0 ? '' : step.args.map(argText).join(',')))
    .join('|');
}

function sqlOf(op: RecordedOp): { sql: string; params: unknown[] } {
  return dialect.sqlToQuery(op.steps[0]?.args[0] as never);
}

const preRead = (over: Record<string, unknown> = {}) => [
  { email: EMAIL, hasPassword: true, role: 'USER', ...over },
];
const GRANTED = { rows: [{ '?column?': 1 }] };
const NO_ROW = { rows: [] };
const INSERTED = { rows: [{ expires_at: EXPIRES }] };

const selfQueue = () => [preRead(), GRANTED, INSERTED];
const adminQueue = () => [preRead(), GRANTED, INSERTED, []];

function loggedValues(): string {
  return JSON.stringify([
    vi.mocked(logger.info).mock.calls,
    vi.mocked(logger.warn).mock.calls,
    vi.mocked(logger.error).mock.calls,
  ]);
}

const events = (level: 'info' | 'warn' | 'error') =>
  vi
    .mocked(logger[level])
    .mock.calls.map((c) => c[0] as Record<string, unknown>)
    .filter((l) => l.event === 'device_enrolment');

async function thrown(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (e: unknown) => e,
  );
}

let spendCalls: Array<{ inside: boolean }>;

beforeEach(() => {
  spendCalls = [];
  vi.mocked(store.spendDeviceTrustGrant).mockImplementation(async () => {
    spendCalls.push({ inside: inTransaction() });
    return true;
  });
  vi.mocked(generateSignInCode).mockImplementation(() => CODE);
  (config as { frontendUrl?: string }).frontendUrl = 'https://app.example';
});

afterEach(() => {
  vi.resetAllMocks();
});

describe('E6: the creation transaction is the F12-style trap', () => {
  for (const [label, request, queue, ttl, other] of [
    ['self', SELF, selfQueue, 600, 86_400],
    ['admin', ADMIN, adminQueue, 86_400, 600],
  ] as const) {
    it(`${label}: no db.* call inside the transaction, no pool grant, and the ops run in order on tx`, async () => {
      const { ops } = installFakeDbTrappingPool(queue());

      const result = await createEnrolment(request);

      expect(result).toEqual({ code: CODE, expiresAt: EXPIRES, accountEmail: EMAIL });
      expect(spendCalls).toEqual([]);
      expect(store.spendDeviceTrustGrant).not.toHaveBeenCalled();
      expect(db.transaction).toHaveBeenCalledTimes(1);

      // The pre-read ran before the transaction, on the pool; the rest ran inside it.
      expect(ops.map((op) => op.root)).toEqual(
        label === 'self'
          ? ['select', 'execute', 'execute']
          : ['select', 'execute', 'execute', 'insert'],
      );
      const [, grant, enrolment, audit] = ops;
      expect(sqlOf(grant!).sql).toContain('INSERT INTO device_trust_grants');
      expect(sqlOf(enrolment!).sql).toContain('INSERT INTO device_enrolments');
      if (label === 'admin') expect(audit?.steps[0]?.args[0]).toBe(adminAuditLog);

      // The TTL: 10 minutes for a code, 24 hours for a link, never the other one.
      const { params } = sqlOf(enrolment!);
      expect(params).toContain(ttl);
      expect(params).not.toContain(other);
    });
  }

  it('self: the enrolment SQL carries the liveness check on the presented refresh token; admin does not', async () => {
    const self = installFakeDbTrappingPool(selfQueue());
    await createEnrolment(SELF);
    expect(self.ops).toHaveLength(3);
    const selfSql = sqlOf(self.ops[2]!);
    expect(selfSql.sql).toContain('refresh_tokens');
    expect(selfSql.params).toContain(hashToken(RAW_TOKEN));

    const admin = installFakeDbTrappingPool(adminQueue());
    await createEnrolment(ADMIN);
    expect(admin.ops).toHaveLength(4);
    expect(sqlOf(admin.ops[2]!).sql).not.toContain('refresh_tokens');
  });
});

describe('E7-E9: refusals that spend nothing', () => {
  it('E7: a Google-only account gets a 409, no transaction and no grant', async () => {
    installFakeDbTrappingPool([preRead({ hasPassword: false })]);

    const err = await thrown(createEnrolment(SELF));

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as Error).message).toBe(
      "This account signs in with Google, so it doesn't use sign-in codes.",
    );
    expect(db.transaction).not.toHaveBeenCalled();
    expect(store.spendDeviceTrustGrant).not.toHaveBeenCalled();
  });

  it('E8: an unknown user gets a 401 "Session ended", and no transaction', async () => {
    installFakeDbTrappingPool([[]]);

    const err = await thrown(createEnrolment(SELF));

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as Error).message).toBe('Session ended');
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('E9: no refresh cookie gets a 401 with no database call at all', async () => {
    const { ops } = installFakeDbTrappingPool(selfQueue());

    const err = await thrown(createEnrolment({ ...SELF, rawRefreshToken: undefined }));

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as Error).message).toBe('Session ended');
    expect(ops).toEqual([]);
    expect(db.transaction).not.toHaveBeenCalled();
    expect(events('info').concat(events('warn'))).toContainEqual(
      expect.objectContaining({ outcome: 'session_gone' }),
    );
  });
});

describe('E10-E11: a failure inside the transaction rolls the grant back', () => {
  it('E10: a refused grant is a 429 with the exact message, the insert never runs, and the callback rejects', async () => {
    const { ops } = installFakeDbTrappingPool([preRead(), NO_ROW]);

    const err = await thrown(createEnrolment(SELF));

    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as Error).message).toBe(
      'This account already added 2 new devices in the last 24 hours. Try again later.',
    );
    expect(ops.filter((op) => op.root === 'execute')).toHaveLength(1);
    await expect(vi.mocked(db.transaction).mock.results[0]?.value).rejects.toBeDefined();
    expect(events('info').concat(events('warn'))).toContainEqual(
      expect.objectContaining({ outcome: 'grant_refused', userId: USER_ID, issuedBy: 'self' }),
    );
  });

  it('E11: an insert that returns no row is a 401, the callback rejects (so the grant rolls back), and session_gone is logged', async () => {
    installFakeDbTrappingPool([preRead(), GRANTED, NO_ROW]);

    const err = await thrown(createEnrolment(SELF));

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as Error).message).toBe('Session ended');
    await expect(vi.mocked(db.transaction).mock.results[0]?.value).rejects.toBeDefined();
    expect(events('info').concat(events('warn'))).toContainEqual(
      expect.objectContaining({ outcome: 'session_gone', userId: USER_ID }),
    );
  });

  it('E11: for an admin the same case is a 409, and the callback still rejects', async () => {
    installFakeDbTrappingPool([preRead(), GRANTED, NO_ROW]);

    const err = await thrown(createEnrolment(ADMIN));

    expect(err).toBeInstanceOf(ConflictError);
    await expect(vi.mocked(db.transaction).mock.results[0]?.value).rejects.toBeDefined();
  });
});

describe('E12: the admin route refuses before it opens a transaction', () => {
  it('an unknown target is a 404', async () => {
    installFakeDbTrappingPool([[]]);
    const err = await thrown(createSignInLink(ADMIN_ID, USER_ID));
    expect(err).toBeInstanceOf(NotFoundError);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('a Google-only target is a 409', async () => {
    installFakeDbTrappingPool([preRead({ hasPassword: false })]);
    const err = await thrown(createSignInLink(ADMIN_ID, USER_ID));
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as Error).message).toBe(
      "This account signs in with Google, so it doesn't use sign-in codes.",
    );
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('FRONTEND_URL unset is a 501, with no database call at all', async () => {
    (config as { frontendUrl?: string }).frontendUrl = undefined;
    const { ops } = installFakeDbTrappingPool(adminQueue());
    const err = await thrown(createSignInLink(ADMIN_ID, USER_ID));
    expect(err).toBeInstanceOf(NotImplementedError);
    expect((err as Error).message).toBe('Sign-in links need FRONTEND_URL');
    expect(ops).toEqual([]);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('W4(a): an ADMIN-role target, another admin or the actor itself, is a 403 and spends no grant', async () => {
    for (const targetId of [USER_ID, ADMIN_ID]) {
      installFakeDbTrappingPool([preRead({ role: 'ADMIN' })]);
      vi.mocked(db.transaction).mockClear();

      const err = await thrown(createSignInLink(ADMIN_ID, targetId));

      expect(err).toBeInstanceOf(ForbiddenError);
      expect(db.transaction).not.toHaveBeenCalled();
      expect(store.spendDeviceTrustGrant).not.toHaveBeenCalled();
    }
  });

  it('a USER or PROMOTER target gets the link, in the fragment, for the registered email', async () => {
    for (const role of ['USER', 'PROMOTER']) {
      installFakeDbTrappingPool([preRead({ role }), GRANTED, INSERTED, []]);
      const result = await createSignInLink(ADMIN_ID, USER_ID);
      expect(result).toEqual({
        link: `https://app.example/sign-in-code#code=${CODE}`,
        accountEmail: EMAIL,
        expiresAt: EXPIRES,
      });
    }
  });
});

describe('E13: the admin audit entry', () => {
  it('is exactly device_enrolment_issued on the target, with no details, and no code anywhere in it', async () => {
    const { ops } = installFakeDbTrappingPool(adminQueue());

    await createEnrolment(ADMIN);

    const [audit] = insertsInto(ops, adminAuditLog);
    expect(audit).toBeDefined();
    const values = audit?.steps.find((s) => s.name === 'values')?.args[0];
    expect(values).toEqual({
      adminId: ADMIN_ID,
      action: 'device_enrolment_issued',
      targetType: 'user',
      targetId: USER_ID,
      details: null,
    });
    // The code and its display form never reach the database; its hash reaches only the enrolment insert.
    const hash = enrolmentCodeHash(CODE);
    for (const op of ops) {
      expect(opText(op)).not.toContain(CODE);
      expect(opText(op)).not.toContain(DISPLAY);
    }
    expect(opText(audit!)).not.toContain(hash);
    expect(ops.filter((op) => opText(op).includes(hash))).toHaveLength(1);
  });
});

describe('E14: redemption', () => {
  const ROW = { id: USER_ID, email: EMAIL, password_hash: HASH };

  it('an unparsable code is a 400 with no database call', async () => {
    const { ops } = installFakeDbTrappingPool([{ rows: [ROW] }]);

    const err = await thrown(redeemEnrolment(EMAIL, 'not a code', {}));

    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toBe('Invalid or expired code');
    expect(ops).toEqual([]);
  });

  it('no row is the same 400', async () => {
    installFakeDbTrappingPool([NO_ROW]);
    const missing = await thrown(redeemEnrolment(EMAIL, DISPLAY, {}));
    installFakeDbTrappingPool([[]]);
    const shape = await thrown(redeemEnrolment(EMAIL, 'nope', {}));

    expect(missing).toBeInstanceOf(ValidationError);
    expect((missing as Error).message).toBe('Invalid or expired code');
    expect({ ...(shape as object), message: (shape as Error).message }).toEqual({
      ...(missing as object),
      message: (missing as Error).message,
    });
    expect((shape as ValidationError).statusCode).toBe((missing as ValidationError).statusCode);
    expect((shape as ValidationError).details).toEqual((missing as ValidationError).details);
  });

  it('a row gives a cookie that verifies against the returned email and hash, after exactly one db op', async () => {
    const { ops } = installFakeDbTrappingPool([{ rows: [ROW] }]);

    const { device } = await redeemEnrolment(EMAIL, DISPLAY, {});

    expect(ops).toHaveLength(1);
    expect(ops[0]?.root).toBe('execute');
    const { sql, params } = sqlOf(ops[0]!);
    expect(sql).toContain('UPDATE device_enrolments');
    expect(params).toEqual([enrolmentCodeHash(CODE), EMAIL]);
    const jar = { [device.set!.name]: device.set!.value };
    expect(verifyPresented(jar, EMAIL, HASH, new Date())).not.toBeNull();
    expect(verifyPresented(jar, EMAIL, OTHER_HASH, new Date())).toBeNull();
  });

  it('mints from the RETURNING row: a different hash on any users read does not change the cookie', async () => {
    const resolver: OpResolver = (op) =>
      op.root === 'select' ? [{ id: USER_ID, email: EMAIL, passwordHash: OTHER_HASH }] : undefined;
    const { ops } = installFakeDbTrappingPool([{ rows: [ROW] }], resolver);

    const { device } = await redeemEnrolment(EMAIL, DISPLAY, {});

    expect(ops).toHaveLength(1);
    const jar = { [device.set!.name]: device.set!.value };
    expect(verifyPresented(jar, EMAIL, HASH, new Date())).not.toBeNull();
    expect(verifyPresented(jar, EMAIL, OTHER_HASH, new Date())).toBeNull();
  });

  it('applies planDeviceCookies to what the browser presented: the cap and the previous-key name', async () => {
    const derive = (secret: string, label: string) =>
      Buffer.from(
        hkdfSync(
          'sha256',
          Buffer.from(secret),
          Buffer.alloc(0),
          `the-drop/login-throttle/${label}`,
          32,
        ),
      );
    const previousName = `dt_${createHmac('sha256', derive(SECRETS.previous, 'device/v1'))
      .update(`name|${EMAIL}`)
      .digest('hex')
      .slice(0, 16)}`;
    expect(previousKid()).toBeDefined();
    // Five other browsers' cookies, oldest first by iat, plus this email's cookie under the previous key.
    const others = [1, 2, 3, 4, 5].map((n) => {
      const other = issueDeviceCookie(
        `other${n}@example.com`,
        HASH,
        new Date(Date.now() - n * 1000),
      );
      return [other.name, other.value] as const;
    });
    const presented = Object.fromEntries([[previousName, 'junk'], ...others]);
    installFakeDbTrappingPool([{ rows: [ROW] }]);

    const { device } = await redeemEnrolment(EMAIL, DISPLAY, presented);

    expect(currentKid()).not.toBe(previousKid());
    expect(device.set?.name).not.toBe(previousName);
    expect(device.expire).toContain(previousName);
    // 5 others, at most 4 kept besides the new cookie: the oldest (n = 5) goes.
    expect(device.expire).toContain(others[4]![0]);
    expect(device.expire).toHaveLength(2);
  });
});

describe('E15: no secret value reaches a log line, on any outcome', () => {
  it('across every create and redeem outcome', async () => {
    const RAW = 'abcde-fghjk';
    // Creation: success (self, admin), refused grant, dead session, store error.
    installFakeDbTrappingPool(selfQueue());
    await createEnrolment(SELF);
    installFakeDbTrappingPool(adminQueue());
    await createEnrolment(ADMIN);
    installFakeDbTrappingPool([preRead(), NO_ROW]);
    await thrown(createEnrolment(SELF));
    installFakeDbTrappingPool([preRead(), GRANTED, NO_ROW]);
    await thrown(createEnrolment(SELF));
    installFakeDbTrappingPool([preRead({ hasPassword: false })]);
    await thrown(createEnrolment(SELF));
    const leak = new DrizzleQueryError(
      `insert into device_enrolments values ($1, $2)`,
      [enrolmentCodeHash(CODE), EMAIL, hashToken(RAW_TOKEN), RAW_TOKEN, CODE],
      Object.assign(new Error(`failed for ${EMAIL} ${CODE}`), { code: '08006' }),
    );
    let n = 0;
    installFakeDbTrappingPool([preRead()], (op) => {
      if (op.root === 'execute' && (n += 1) === 2) throw leak;
      return op.root === 'execute' ? GRANTED : undefined;
    });
    await thrown(createEnrolment(SELF));
    // Redemption: success, miss, unparsable, store error.
    installFakeDbTrappingPool([{ rows: [{ id: USER_ID, email: EMAIL, password_hash: HASH }] }]);
    await redeemEnrolment(EMAIL, RAW, {});
    installFakeDbTrappingPool([NO_ROW]);
    await thrown(redeemEnrolment(EMAIL, RAW, {}));
    await thrown(redeemEnrolment(EMAIL, 'bad', {}));
    installFakeDbTrappingPool([], () => {
      throw leak;
    });
    await thrown(redeemEnrolment(EMAIL, RAW, {}));

    const logged = loggedValues();
    for (const secret of [
      CODE,
      DISPLAY,
      RAW,
      enrolmentCodeHash(CODE),
      EMAIL,
      RAW_TOKEN,
      hashToken(RAW_TOKEN),
      HASH,
    ]) {
      expect(logged).not.toContain(secret);
    }
    expect(events('info').length + events('warn').length + events('error').length).toBeGreaterThan(
      8,
    );
  });
});

describe('E16: a store error is a 503 and logs a code and a class only', () => {
  const drizzle = (cause: Error) =>
    new DrizzleQueryError(
      'insert into device_enrolments values ($1, $2)',
      [enrolmentCodeHash(CODE), EMAIL],
      cause,
    );
  const errorLine = () => events('error').find((l) => l.outcome === 'store_error');

  it('from the insert', async () => {
    let n = 0;
    installFakeDbTrappingPool([preRead()], (op) => {
      if (op.root !== 'execute') return undefined;
      n += 1;
      if (n === 2) throw drizzle(Object.assign(new Error(`bad row ${EMAIL}`), { code: '23505' }));
      return GRANTED;
    });

    const err = await thrown(createEnrolment(SELF));

    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(errorLine()).toEqual({
      event: 'device_enrolment',
      outcome: 'store_error',
      code: '23505',
      errorClass: expect.any(String),
    });
    expect(loggedValues()).not.toContain(EMAIL);
    expect(loggedValues()).not.toContain('bad row');
    expect(loggedValues()).not.toContain('insert into');
  });

  it('from the redemption', async () => {
    installFakeDbTrappingPool([], () => {
      throw drizzle(Object.assign(new Error(`conn ${EMAIL}`), { code: 'ECONNREFUSED' }));
    });

    const err = await thrown(redeemEnrolment(EMAIL, DISPLAY, {}));

    expect(err).toBeInstanceOf(ServiceUnavailableError);
    expect(errorLine()).toMatchObject({ outcome: 'store_error', errorClass: 'ECONNREFUSED' });
    expect(Object.keys(errorLine()!).sort()).toEqual(['code', 'errorClass', 'event', 'outcome']);
    expect(loggedValues()).not.toContain(EMAIL);
    expect(loggedValues()).not.toContain('conn ');
  });
});

describe('N-2: a database error in the pre-read is the same 503', () => {
  it('logs a code and a class only, and opens no transaction', async () => {
    installFakeDbTrappingPool([], (op) => {
      if (op.root === 'select') {
        throw new DrizzleQueryError(
          'select "email" from "users" where "users"."id" = $1',
          [USER_ID],
          Object.assign(new Error(`down ${EMAIL}`), { code: 'ECONNREFUSED' }),
        );
      }
      return undefined;
    });

    for (const request of [SELF, ADMIN]) {
      const err = await thrown(createEnrolment(request));
      expect(err).toBeInstanceOf(ServiceUnavailableError);
    }
    expect(db.transaction).not.toHaveBeenCalled();
    const line = events('error').find((l) => l.outcome === 'store_error');
    expect(line).toMatchObject({ outcome: 'store_error', errorClass: 'ECONNREFUSED' });
    expect(loggedValues()).not.toContain(EMAIL);
    expect(loggedValues()).not.toContain('select ');
  });
});

describe('the 409 and the audit stay on the right side of the transaction', () => {
  it('an AppError thrown inside the transaction is rethrown as it is', async () => {
    installFakeDbTrappingPool([preRead(), GRANTED, INSERTED, []], (op) => {
      if (op.root === 'insert') throw new ConflictError('from the audit');
      return undefined;
    });
    const err = await thrown(createEnrolment(ADMIN));
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as Error).message).toBe('from the audit');
  });
});
