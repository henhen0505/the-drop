import { createHash, randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcrypt';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { inArray, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { Client } from 'pg';
import supertest from 'supertest';
import { createApp } from '../../src/app';
import { config } from '../../src/config/index';
import { db, pool } from '../../src/db/client';
import { passwordResetTokens } from '../../src/db/schema/auth';
import { users } from '../../src/db/schema/users';
import {
  createRefreshToken,
  loginUser,
  logoutSession,
  resetPassword,
  rotateRefreshToken,
  signAccessToken,
} from '../../src/modules/auth/auth.service';
import { verifyPresented } from '../../src/modules/auth/device-cookie';
import { createEnrolment, redeemEnrolment } from '../../src/modules/auth/device-enrolment.service';
import { accountKey, deviceKey, enrolmentCodeHash } from '../../src/modules/auth/login-throttle';
import { formatSignInCode, generateSignInCode } from '../../src/modules/auth/sign-in-code';
import { RateLimitedError, ServiceUnavailableError } from '../../src/utils/errors';
import { waitForWaiterOn } from './reports-harness';

// The real generator, wrapped so RL-7 can fix one code.
vi.mock('../../src/modules/auth/sign-in-code', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/modules/auth/sign-in-code')>();
  return { ...actual, generateSignInCode: vi.fn(actual.generateSignInCode) };
});

// Real Postgres, migration 0019 applied (see vitest.realdb.config.ts), real bcrypt (cost 4 for
// fixtures). Sign-in codes and admin links (architecture/design-login-throttling.md R4.14, R4.15):
// the password-digest binding, the live-session check, the grant rollback and the races. The two
// gated races (RL-2, RL-5) park one side on a row lock a pg.Client holds, and confirm the wait in
// pg_stat_activity before they release it: no sleeps decide an interleaving.

const PASSWORD = 'correct horse enrol';
const NEW_PASSWORD = 'a brand new password 19';
const GRACE_MS = config.jwt.refreshReuseGraceSeconds * 1000;
const PAST_GRACE_MS = GRACE_MS + 90_000;

const createdUserIds: string[] = [];
const accountEmails: string[] = [];
const deviceKeys: string[] = [];

interface TestUser {
  id: string;
  email: string;
}

async function makeUser(
  label = 'enrol',
  opts: { role?: 'USER' | 'ADMIN'; password?: string | null } = {},
): Promise<TestUser> {
  const email = `realdb-${label}-${randomUUID()}@example.test`;
  const password = opts.password === undefined ? PASSWORD : opts.password;
  const [row] = await db
    .insert(users)
    .values({
      email,
      displayName: 'Realdb Enrol',
      role: opts.role ?? 'USER',
      passwordHash: password === null ? null : await bcrypt.hash(password, 4),
    })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert returned no row');
  createdUserIds.push(row.id);
  accountEmails.push(email);
  return { id: row.id, email };
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

async function liveSession(userId: string): Promise<string> {
  return (await createRefreshToken(userId, db)).rawToken;
}

const bearerFor = (user: TestUser) =>
  `Bearer ${signAccessToken({ sub: user.id, email: user.email, role: 'USER' })}`;

async function makeResetToken(userId: string): Promise<string> {
  const rawToken = randomBytes(32).toString('hex');
  await db.insert(passwordResetTokens).values({
    userId,
    tokenHash: sha256(rawToken),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  return rawToken;
}

async function rowsOf<T extends Record<string, unknown>>(query: ReturnType<typeof sql>) {
  const { rows } = await db.execute<T>(query);
  return rows;
}

async function enrolmentRows(userId: string) {
  const rows = await rowsOf<{
    code_hash: string;
    issued_by: string;
    used_at: Date | string | null;
    expires_at: Date | string;
  }>(
    sql`SELECT code_hash, issued_by, used_at, expires_at FROM device_enrolments WHERE user_id = ${userId}::uuid ORDER BY expires_at`,
  );
  // The driver may hand timestamptz back as text or as a Date; the tests want one shape.
  return rows.map((r) => ({
    ...r,
    used_at: r.used_at === null ? null : new Date(r.used_at),
    expires_at: new Date(r.expires_at),
  }));
}

/** The grant row as text, so equality is byte equality; null when there is no row. */
async function grantRow(userId: string): Promise<string | null> {
  const rows = await rowsOf<{ g: string }>(
    sql`SELECT g::text AS g FROM device_trust_grants g WHERE user_id = ${userId}::uuid`,
  );
  return rows[0]?.g ?? null;
}

async function seedGrants(userId: string, olderHoursAgo: number | null, newerHoursAgo: number) {
  await db.execute(sql`
    INSERT INTO device_trust_grants (user_id, older_at, newer_at)
    VALUES (${userId}::uuid,
            ${olderHoursAgo === null ? sql`NULL::timestamptz` : sql`clock_timestamp() - ${olderHoursAgo}::int * interval '1 hour'`},
            clock_timestamp() - ${newerHoursAgo}::int * interval '1 hour')`);
}

function noteDeviceCookie(value: string): void {
  const [, kid, nonce] = value.split('.');
  if (kid && nonce) deviceKeys.push(deviceKey(nonce, kid));
}

/** The `name=value` pairs of the dt_* cookies a response set. */
function deviceCookiesOf(res: { headers: Record<string, unknown> }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of ([] as string[]).concat((res.headers['set-cookie'] as string[]) ?? [])) {
    const [pair, ...attrs] = line.split('; ');
    if (!pair?.startsWith('dt_')) continue;
    if (attrs.some((a) => a === 'Max-Age=0')) continue;
    const eq = pair.indexOf('=');
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
    noteDeviceCookie(pair.slice(eq + 1));
  }
  return out;
}

const cookieHeader = (...jars: Array<Record<string, string>>) =>
  jars.flatMap((j) => Object.entries(j).map(([k, v]) => `${k}=${v}`)).join('; ');

const redeemHttp = (app: ReturnType<typeof createApp>, email: string, code: string) =>
  supertest(app).post('/api/v1/auth/device-enrolment').send({ email, code });

const createHttp = (app: ReturnType<typeof createApp>, bearer: string, cookie?: string) => {
  const req = supertest(app).post('/api/v1/auth/sign-in-codes').set('Authorization', bearer);
  return (cookie === undefined ? req : req.set('Cookie', `refreshToken=${cookie}`)).send();
};

const SELF = (user: TestUser, rawRefreshToken: string | undefined) =>
  ({ issuedBy: 'self', userId: user.id, rawRefreshToken }) as const;
const ADMIN = (admin: TestUser, target: TestUser) =>
  ({ issuedBy: 'admin', userId: target.id, adminId: admin.id }) as const;

async function seedBackoff(email: string): Promise<void> {
  await db.execute(sql`
    INSERT INTO login_throttle (key_hash, is_device, failures, last_failure_at, next_attempt_at)
    VALUES (${accountKey(email)}, false, 8, clock_timestamp(), clock_timestamp() + interval '10 minutes')
    ON CONFLICT (key_hash) DO UPDATE SET failures = 8, next_attempt_at = clock_timestamp() + interval '10 minutes'`);
}

/** Holds a row lock on one connection until released, and reports that connection's backend pid. */
async function holdRowLock(lock: ReturnType<typeof sql>) {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  await client.query('BEGIN');
  const query = new PgDialect().sqlToQuery(lock);
  await client.query(query.sql, query.params);
  const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
  return {
    pid: rows[0]!.pid,
    release: async () => {
      await client.query('COMMIT');
      await client.end();
    },
    abandon: async () => {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end().catch(() => undefined);
    },
  };
}

afterAll(async () => {
  if (deviceKeys.length > 0) {
    const keys = sql.join(
      deviceKeys.map((k) => sql`${k}`),
      sql`, `,
    );
    await db.execute(sql`DELETE FROM login_throttle WHERE key_hash IN (${keys})`);
  }
  for (const email of accountEmails) {
    await db.execute(sql`DELETE FROM login_throttle WHERE key_hash = ${accountKey(email)}`);
  }
  if (createdUserIds.length > 0) {
    const ids = sql.join(
      createdUserIds.map((u) => sql`${u}::uuid`),
      sql`, `,
    );
    await db.execute(sql`DELETE FROM device_enrolments WHERE user_id IN (${ids})`);
    await db.execute(sql`DELETE FROM device_trust_grants WHERE user_id IN (${ids})`);
    await db.execute(sql`DELETE FROM admin_audit_log WHERE admin_id IN (${ids})`);
    await db.delete(users).where(inArray(users.id, createdUserIds));
  }
  await pool.end();
});

describe('PG 15e: a redeemed code gives a browser its own budget through an account backoff', () => {
  it('seeded backoff, redeem a self code, then log in with the correct password through a device bucket', async () => {
    const app = createApp();
    const user = await makeUser('15e');
    await seedBackoff(user.email);
    const refused = await supertest(app)
      .post('/api/v1/auth/login')
      .send({ email: user.email, password: PASSWORD });
    expect(refused.status).toBe(429);

    const { code } = await createEnrolment(SELF(user, await liveSession(user.id)));
    const redeemed = await redeemHttp(app, user.email, formatSignInCode(code));
    expect(redeemed.status).toBe(200);
    expect(redeemed.body).toEqual({
      data: { message: 'Code accepted. Sign in with your password.' },
    });
    const jar = deviceCookiesOf(redeemed);
    expect(Object.keys(jar)).toHaveLength(1);

    const login = await supertest(app)
      .post('/api/v1/auth/login')
      .set('Cookie', cookieHeader(jar))
      .send({ email: user.email, password: PASSWORD });
    expect(login.status).toBe(200);
    deviceCookiesOf(login);
    const [, kid, nonce] = Object.values(jar)[0]!.split('.');
    const device = await rowsOf<{ failures: number; is_device: boolean }>(
      sql`SELECT failures, is_device FROM login_throttle WHERE key_hash = ${deviceKey(nonce!, kid!)}`,
    );
    expect(device).toEqual([{ failures: 1, is_device: true }]);
    // The account bucket stayed in its backoff.
    const account = await rowsOf<{ failures: number }>(
      sql`SELECT failures FROM login_throttle WHERE key_hash = ${accountKey(user.email)}`,
    );
    expect(account).toEqual([{ failures: 8 }]);

    // Single use: the same code again is the one generic 400.
    const again = await redeemHttp(app, user.email, formatSignInCode(code));
    expect(again.status).toBe(400);
    expect(again.body.error.message).toBe('Invalid or expired code');
    expect(deviceCookiesOf(again)).toEqual({});
  });
});

describe('PG 17: a code is bound to the account it was made for', () => {
  it("A's code with B's email is a 400 and stays unused; with A's email it works, and the cookie verifies only for A", async () => {
    const a = await makeUser('17a');
    const b = await makeUser('17b');
    const { code } = await createEnrolment(SELF(a, await liveSession(a.id)));

    await expect(redeemEnrolment(b.email, code, {})).rejects.toMatchObject({
      message: 'Invalid or expired code',
      statusCode: 400,
    });
    expect((await enrolmentRows(a.id))[0]?.used_at).toBeNull();

    const { device } = await redeemEnrolment(a.email, code, {});
    noteDeviceCookie(device.set!.value);
    expect((await enrolmentRows(a.id))[0]?.used_at).not.toBeNull();

    const hashes = await rowsOf<{ id: string; password_hash: string }>(
      sql`SELECT id, password_hash FROM users WHERE id IN (${a.id}::uuid, ${b.id}::uuid)`,
    );
    const hashOf = (id: string) => hashes.find((h) => h.id === id)!.password_hash;
    const jar = { [device.set!.name]: device.set!.value };
    expect(verifyPresented(jar, a.email, hashOf(a.id), new Date())).not.toBeNull();
    expect(verifyPresented(jar, b.email, hashOf(b.id), new Date())).toBeNull();
    expect(verifyPresented(jar, a.email, hashOf(b.id), new Date())).toBeNull();
  });
});

describe('RL-1: a reset to the same password string still voids every outstanding code', () => {
  it('a self code and an admin code both give 400 after the reset, with no cookie, and stay unused', async () => {
    const admin = await makeUser('rl1-admin', { role: 'ADMIN' });
    const user = await makeUser('rl1');
    const self = await createEnrolment(SELF(user, await liveSession(user.id)));
    const link = await createEnrolment(ADMIN(admin, user));

    const { device } = await resetPassword(await makeResetToken(user.id), PASSWORD, {});
    noteDeviceCookie(device.set!.value);

    for (const { code } of [self, link]) {
      await expect(redeemEnrolment(user.email, code, {})).rejects.toMatchObject({
        message: 'Invalid or expired code',
      });
    }
    const rows = await enrolmentRows(user.id);
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.used_at === null)).toBe(true);
  });
});

describe('RL-2: an admin code created concurrently with a reset, committing after it (gated)', () => {
  it('reads the old hash, the reset completes, the creation commits afterwards, and the code is dead', async () => {
    const admin = await makeUser('rl2-admin', { role: 'ADMIN' });
    const target = await makeUser('rl2');
    const lock = await holdRowLock(
      sql`SELECT 1 FROM users WHERE id = ${admin.id}::uuid FOR UPDATE`,
    );
    let creation: Promise<{ code: string }> | undefined;
    try {
      creation = createEnrolment(ADMIN(admin, target));
      creation.catch(() => undefined);
      // The creation has read T's old hash in its INSERT ... SELECT and is parked at the audit
      // insert's foreign-key check on the admin's row.
      await waitForWaiterOn(lock.pid);
      expect(await enrolmentRows(target.id)).toEqual([]);

      const { device } = await resetPassword(await makeResetToken(target.id), NEW_PASSWORD, {});
      noteDeviceCookie(device.set!.value);

      await lock.release();
      const { code } = await creation;
      expect(await enrolmentRows(target.id)).toHaveLength(1);
      await expect(redeemEnrolment(target.email, code, {})).rejects.toMatchObject({
        message: 'Invalid or expired code',
      });
      expect((await enrolmentRows(target.id))[0]?.used_at).toBeNull();
    } finally {
      await lock.abandon();
      await creation?.catch(() => undefined);
    }
  });
});

describe('RL-3: a spent budget is a 429 and changes nothing', () => {
  it('with 2 grants in the last 24 h, self and admin creation both give 429, no row, and the grant row is byte-equal', async () => {
    const admin = await makeUser('rl3-admin', { role: 'ADMIN' });
    const user = await makeUser('rl3');
    await seedGrants(user.id, 2, 1);
    const before = await grantRow(user.id);
    expect(before).not.toBeNull();

    const self = await createEnrolment(SELF(user, await liveSession(user.id))).catch((e) => e);
    const link = await createEnrolment(ADMIN(admin, user)).catch((e) => e);

    for (const err of [self, link]) {
      expect(err).toBeInstanceOf(RateLimitedError);
      expect(err.message).toBe(
        'This account already added 2 new devices in the last 24 hours. Try again later.',
      );
    }
    expect(await enrolmentRows(user.id)).toEqual([]);
    expect(await grantRow(user.id)).toBe(before);
  });

  it('a grant older than 24 h frees a slot', async () => {
    const user = await makeUser('rl3-old');
    await seedGrants(user.id, 30, 1);
    await expect(createEnrolment(SELF(user, await liveSession(user.id)))).resolves.toBeDefined();
  });
});

describe('RL-4: the admin audit row', () => {
  it('is exactly one device_enrolment_issued row on the target, with no details and no code anywhere', async () => {
    const admin = await makeUser('rl4-admin', { role: 'ADMIN' });
    const target = await makeUser('rl4');

    const { code } = await createEnrolment(ADMIN(admin, target));

    const audit = await rowsOf<{
      whole: string;
      action: string;
      target_id: string;
      details: unknown;
    }>(
      sql`SELECT a::text AS whole, action, target_id::text AS target_id, details FROM admin_audit_log a WHERE admin_id = ${admin.id}::uuid`,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'device_enrolment_issued',
      target_id: target.id,
      details: null,
    });
    for (const secret of [code, formatSignInCode(code), enrolmentCodeHash(code)]) {
      expect(audit[0]!.whole).not.toContain(secret);
    }
    const rows = await enrolmentRows(target.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ issued_by: 'admin', code_hash: enrolmentCodeHash(code) });
    // 24 hours, give or take the statement's own time.
    const hours = (rows[0]!.expires_at.getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect(hours).toBeLessThanOrEqual(24);
  });
});

describe('RL-5: a self code created while a reset completes (gated)', () => {
  it('passes its pre-read, parks at the grant, the reset completes, and the creation is a 401 that spends nothing', async () => {
    const user = await makeUser('rl5');
    const token = await liveSession(user.id);
    await seedGrants(user.id, null, 1);
    const seed = await grantRow(user.id);
    const lock = await holdRowLock(
      sql`SELECT 1 FROM device_trust_grants WHERE user_id = ${user.id}::uuid FOR UPDATE`,
    );
    let creation: Promise<unknown> | undefined;
    try {
      creation = createEnrolment(SELF(user, token)).catch((e: unknown) => e);
      await waitForWaiterOn(lock.pid);

      const { device } = await resetPassword(await makeResetToken(user.id), NEW_PASSWORD, {});
      noteDeviceCookie(device.set!.value);

      await lock.release();
      const outcome = await creation;
      expect(outcome).toMatchObject({ message: 'Session ended', statusCode: 401 });
      expect(await enrolmentRows(user.id)).toEqual([]);
      expect(await grantRow(user.id)).toBe(seed);
    } finally {
      await lock.abandon();
      await creation;
    }
  });
});

describe('RL-6: the live-session check, over HTTP', () => {
  it('W3(b): after a reset and a new sign-in, the old access token with the old family cookie is a 401 that spends nothing', async () => {
    const app = createApp();
    const a = await makeUser('rl6');
    const bearer = bearerFor(a);
    const f1 = await liveSession(a.id);
    await resetPassword(await makeResetToken(a.id), NEW_PASSWORD, {}).then((r) =>
      noteDeviceCookie(r.device.set!.value),
    );
    const f2 = await loginUser({ email: a.email, password: NEW_PASSWORD });
    noteDeviceCookie(f2.device.set!.value);
    const before = await grantRow(a.id);

    const stale = await createHttp(app, bearer, f1);
    const none = await createHttp(app, bearer);

    expect(stale.status).toBe(401);
    expect(none.status).toBe(401);
    expect(await enrolmentRows(a.id)).toEqual([]);
    expect(await grantRow(a.id)).toBe(before);
    // The live family is what a real session presents, and it works.
    const live = await createHttp(app, bearer, f2.refreshToken);
    expect(live.status).toBe(201);
  });

  it("W2: A's access token with B's live refresh cookie is a 401, no row, and A's grant row unchanged", async () => {
    const app = createApp();
    const a = await makeUser('rl6-a');
    const b = await makeUser('rl6-b');
    const bCookie = await liveSession(b.id);
    await seedGrants(a.id, null, 3);
    const before = await grantRow(a.id);

    const res = await createHttp(app, bearerFor(a), bCookie);

    expect(res.status).toBe(401);
    expect(await enrolmentRows(a.id)).toEqual([]);
    expect(await enrolmentRows(b.id)).toEqual([]);
    expect(await grantRow(a.id)).toBe(before);
  });

  it('control: a token rotated within the reuse grace still proves a live family (201)', async () => {
    const app = createApp();
    const a = await makeUser('rl6-grace');
    const t0 = await liveSession(a.id);
    const rotated = await rotateRefreshToken(t0);
    noteDeviceCookie(rotated.device.set?.value ?? '');

    const res = await createHttp(app, bearerFor(a), t0);

    expect(res.status).toBe(201);
    expect(res.body.data.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(await enrolmentRows(a.id)).toHaveLength(1);
  });

  it('W1: a token rotated beyond the reuse grace is a 401, with no row and no grant spent, though its family is live', async () => {
    const app = createApp();
    const a = await makeUser('rl6-stale');
    const t0 = await liveSession(a.id);
    const rotated = await rotateRefreshToken(t0);
    noteDeviceCookie(rotated.device.set?.value ?? '');
    await db.execute(sql`
      UPDATE refresh_tokens SET revoked_at = ${new Date(Date.now() - PAST_GRACE_MS).toISOString()}::timestamptz
      WHERE token_hash = ${sha256(t0)}`);
    // Rotation itself may have spent a mint grant; what matters is that the refused call spends none.
    const before = await grantRow(a.id);

    const stale = await createHttp(app, bearerFor(a), t0);

    expect(stale.status).toBe(401);
    expect(await enrolmentRows(a.id)).toEqual([]);
    expect(await grantRow(a.id)).toBe(before);
    // The family has a live head: its successor works.
    const head = await createHttp(app, bearerFor(a), rotated.refreshToken);
    expect(head.status).toBe(201);
    expect(await enrolmentRows(a.id)).toHaveLength(1);
  });

  it('W1: a token revoked for any reason other than a rotation is no proof either', async () => {
    const app = createApp();
    const a = await makeUser('rl6-logout');
    const t0 = await liveSession(a.id);
    // A live token of a different family: a check on "any live family of the user" would pass.
    await liveSession(a.id);
    await db.execute(sql`
      UPDATE refresh_tokens SET revoked_at = clock_timestamp(), revoked_reason = 'LOGOUT'
      WHERE token_hash = ${sha256(t0)}`);

    const res = await createHttp(app, bearerFor(a), t0);

    expect(res.status).toBe(401);
    expect(await enrolmentRows(a.id)).toEqual([]);
  });

  it.each(['reset', 'logout'] as const)(
    'W-A: a token rotated within the grace is no proof once its successor is dead (%s), though other families are live',
    async (how) => {
      const app = createApp();
      const a = await makeUser(`rl6-head-${how}`);
      const t0 = await liveSession(a.id);
      const rotated = await rotateRefreshToken(t0);
      noteDeviceCookie(rotated.device.set?.value ?? '');
      // A second live family: a check on "any live token" would pass on it.
      await liveSession(a.id);
      const bearer = bearerFor(a);
      if (how === 'reset') {
        const r = await resetPassword(await makeResetToken(a.id), NEW_PASSWORD, {});
        noteDeviceCookie(r.device.set!.value);
        const again = await loginUser({ email: a.email, password: NEW_PASSWORD });
        noteDeviceCookie(again.device.set!.value);
      } else {
        await logoutSession(rotated.refreshToken, a.id);
      }
      const before = await grantRow(a.id);

      // t0 is ROTATED seconds ago (inside the grace); the head of its family is dead.
      const res = await createHttp(app, bearer, t0);

      expect(res.status).toBe(401);
      expect(await enrolmentRows(a.id)).toEqual([]);
      expect(await grantRow(a.id)).toBe(before);
    },
  );

  it('N2: a family whose live head has expired is a 401', async () => {
    const app = createApp();
    const a = await makeUser('rl6-expired');
    const t0 = await liveSession(a.id);
    await db.execute(sql`
      UPDATE refresh_tokens SET expires_at = clock_timestamp() - interval '1 second'
      WHERE token_hash = ${sha256(t0)}`);

    const res = await createHttp(app, bearerFor(a), t0);

    expect(res.status).toBe(401);
    expect(await enrolmentRows(a.id)).toEqual([]);
  });
});

describe('RL-7: a failed insert rolls the grant back', () => {
  it('a 23505 on the code hash is a 503, and the grant row is as it was (absent, and with one slot used)', async () => {
    const other = await makeUser('rl7-other');
    const clash = 'ABCDEFGHJK';
    await db.execute(sql`
      INSERT INTO device_enrolments (code_hash, user_id, issued_by, password_digest, expires_at)
      VALUES (${enrolmentCodeHash(clash)}, ${other.id}::uuid, 'self', ${'0'.repeat(64)}, clock_timestamp() + interval '1 hour')`);

    for (const seeded of [false, true]) {
      const user = await makeUser(seeded ? 'rl7-seeded' : 'rl7-fresh');
      if (seeded) await seedGrants(user.id, null, 1);
      const before = await grantRow(user.id);
      vi.mocked(generateSignInCode).mockReturnValueOnce(clash);

      const err = await createEnrolment(SELF(user, await liveSession(user.id))).catch((e) => e);

      expect(err).toBeInstanceOf(ServiceUnavailableError);
      expect(await grantRow(user.id)).toBe(before);
      expect(await enrolmentRows(user.id)).toEqual([]);
    }
  });
});

describe('RL-8: expiry and single use', () => {
  it('a code past its expiry is a 400', async () => {
    const user = await makeUser('rl8-exp');
    const { code } = await createEnrolment(SELF(user, await liveSession(user.id)));
    await db.execute(sql`
      UPDATE device_enrolments SET expires_at = clock_timestamp() - interval '1 second'
      WHERE code_hash = ${enrolmentCodeHash(code)}`);

    await expect(redeemEnrolment(user.email, code, {})).rejects.toMatchObject({
      message: 'Invalid or expired code',
    });
    expect((await enrolmentRows(user.id))[0]?.used_at).toBeNull();
  });

  it('five parallel redemptions of one live code give exactly one success, and used_at is set', async () => {
    const user = await makeUser('rl8-par');
    const { code } = await createEnrolment(SELF(user, await liveSession(user.id)));

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => redeemEnrolment(user.email, code, {})),
    );

    const ok = results.filter((r) => r.status === 'fulfilled');
    expect(ok).toHaveLength(1);
    for (const r of ok) {
      const { device } = (r as PromiseFulfilledResult<Awaited<ReturnType<typeof redeemEnrolment>>>)
        .value;
      noteDeviceCookie(device.set!.value);
    }
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(4);
    expect((await enrolmentRows(user.id))[0]?.used_at).not.toBeNull();
  });
});

describe('RL-9: the budget holds under a burst', () => {
  it('five parallel self creations for one fresh user give two successes, three 429s and two rows', async () => {
    const user = await makeUser('rl9');
    const token = await liveSession(user.id);

    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => createEnrolment(SELF(user, token))),
    );

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(2);
    const refused = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(refused).toHaveLength(3);
    expect(refused.every((r) => r.reason instanceof RateLimitedError)).toBe(true);
    expect(await enrolmentRows(user.id)).toHaveLength(2);
  });
});

describe('the Google-only and admin refusals spend nothing', () => {
  it('a Google-only account is a 409 for both kinds, with no grant row', async () => {
    const admin = await makeUser('g-admin', { role: 'ADMIN' });
    const google = await makeUser('g-only', { password: null });

    const self = await createEnrolment(SELF(google, await liveSession(google.id))).catch((e) => e);
    const link = await createEnrolment(ADMIN(admin, google)).catch((e) => e);

    expect(self.statusCode).toBe(409);
    expect(link.statusCode).toBe(409);
    expect(await grantRow(google.id)).toBeNull();
  });

  it('an ADMIN-role target, the actor included, is a 403 with no grant row', async () => {
    const admin = await makeUser('w4-admin', { role: 'ADMIN' });
    const other = await makeUser('w4-other', { role: 'ADMIN' });

    const another = await createEnrolment(ADMIN(admin, other)).catch((e) => e);
    const itself = await createEnrolment(ADMIN(admin, admin)).catch((e) => e);

    expect(another.statusCode).toBe(403);
    expect(itself.statusCode).toBe(403);
    expect(await grantRow(other.id)).toBeNull();
    expect(await grantRow(admin.id)).toBeNull();
    expect(await enrolmentRows(other.id)).toEqual([]);
  });
});

describe('the digest is computed by Postgres', () => {
  it('the stored digest equals the SHA-256 of the password hash Node sees', async () => {
    const user = await makeUser('digest');
    await createEnrolment(SELF(user, await liveSession(user.id)));

    const [row] = await rowsOf<{ stored: string; hash: string }>(sql`
      SELECT e.password_digest AS stored, u.password_hash AS hash
      FROM device_enrolments e JOIN users u ON u.id = e.user_id WHERE e.user_id = ${user.id}::uuid`);

    expect(row?.stored).toBe(sha256(row!.hash));
  });
});
