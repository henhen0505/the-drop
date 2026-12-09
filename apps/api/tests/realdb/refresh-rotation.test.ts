import { createHash, randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { refreshTokens } from '../../src/db/schema/auth';
import { users } from '../../src/db/schema/users';
import { createRefreshToken, rotateRefreshToken } from '../../src/modules/auth/auth.service';
import { UnauthorizedError } from '../../src/utils/errors';
import { pgErrorCode } from '../../src/utils/pg-error';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). Mocks can't prove that the
// conditional UPDATE serializes concurrent rotations or that the revoke and the insert share a
// transaction, so these tests run against the actual database.

const createdUserIds: string[] = [];

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function makeUser(): Promise<string> {
  const [user] = await db
    .insert(users)
    .values({ email: `realdb-${randomUUID()}@example.test`, displayName: 'Realdb User' })
    .returning({ id: users.id });
  if (!user) throw new Error('user insert returned no row');
  createdUserIds.push(user.id);
  return user.id;
}

async function tokensOf(userId: string) {
  return db.select().from(refreshTokens).where(eq(refreshTokens.userId, userId));
}

async function settle(promises: Array<Promise<unknown>>) {
  const results = await Promise.allSettled(promises);
  const won = results.filter((r) => r.status === 'fulfilled');
  const lost = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  return { won, lost };
}

afterEach(async () => {
  if (createdUserIds.length > 0) {
    // refresh_tokens cascade with the user.
    await db.delete(users).where(inArray(users.id, createdUserIds.splice(0)));
  }
});

afterAll(async () => {
  // loginUser and rotateRefreshToken write throttle and grant rows, which have no foreign key to
  // users, so deleting the test users doesn't remove them. Realdb files run one at a time.
  await db.execute(sql`DELETE FROM login_throttle`);
  await db.execute(sql`DELETE FROM device_trust_grants`);
  await pool.end();
});

describe('rotateRefreshToken against real Postgres', () => {
  it('lets exactly one of two concurrent refreshes win; the other gets the grace 401 and nothing is revoked', async () => {
    const userId = await makeUser();
    const { rawToken } = await createRefreshToken(userId, db);

    const { won, lost } = await settle([
      rotateRefreshToken(rawToken),
      rotateRefreshToken(rawToken),
    ]);

    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toBeInstanceOf(UnauthorizedError);
    expect((lost[0]!.reason as UnauthorizedError).details).toEqual({ reason: 'ROTATED_RECENTLY' });

    const rows = await tokensOf(userId);
    expect(rows).toHaveLength(2);
    const old = rows.find((r) => r.tokenHash === sha256(rawToken));
    expect(old?.revokedReason).toBe('ROTATED');
    expect(old?.revokedAt).not.toBeNull();
    const fresh = rows.filter((r) => r.tokenHash !== sha256(rawToken));
    expect(fresh).toHaveLength(1);
    expect(fresh[0]!.revokedAt).toBeNull();
  });

  it('keeps that to one winner under heavier contention', async () => {
    const userId = await makeUser();
    const { rawToken } = await createRefreshToken(userId, db);

    const { won, lost } = await settle(
      Array.from({ length: 8 }, () => rotateRefreshToken(rawToken)),
    );

    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(7);
    for (const l of lost) {
      expect((l.reason as UnauthorizedError).details).toEqual({ reason: 'ROTATED_RECENTLY' });
    }
    const rows = await tokensOf(userId);
    expect(rows).toHaveLength(2);
    expect(rows.filter((r) => r.revokedAt === null)).toHaveLength(1);
    expect(rows.some((r) => r.revokedReason === 'REUSE_DETECTED')).toBe(false);
  });

  it('keeps the new session usable after a grace-window replay', async () => {
    const userId = await makeUser();
    const { rawToken } = await createRefreshToken(userId, db);
    const first = await rotateRefreshToken(rawToken);

    await expect(rotateRefreshToken(rawToken)).rejects.toMatchObject({
      details: { reason: 'ROTATED_RECENTLY' },
    });

    const second = await rotateRefreshToken(first.refreshToken);
    expect(second.refreshToken).not.toBe(first.refreshToken);
  });

  it('revokes every session when a rotated token is replayed past the grace window', async () => {
    const userId = await makeUser();
    const { rawToken } = await createRefreshToken(userId, db);
    const otherDevice = await createRefreshToken(userId, db);
    const rotated = await rotateRefreshToken(rawToken);

    // Age the revocation past JWT_REFRESH_REUSE_GRACE_SECONDS (default 30 s).
    await db
      .update(refreshTokens)
      .set({ revokedAt: new Date(Date.now() - 120_000) })
      .where(eq(refreshTokens.tokenHash, sha256(rawToken)));

    const err = await rotateRefreshToken(rawToken).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(UnauthorizedError);
    expect((err as UnauthorizedError).details).toBeUndefined();
    const rows = await tokensOf(userId);
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.revokedAt !== null)).toBe(true);
    const byHash = new Map(rows.map((r) => [r.tokenHash, r]));
    expect(byHash.get(sha256(rotated.refreshToken))?.revokedReason).toBe('REUSE_DETECTED');
    expect(byHash.get(sha256(otherDevice.rawToken))?.revokedReason).toBe('REUSE_DETECTED');
    // The aged token keeps its original reason; revoke-all skips already revoked rows.
    expect(byHash.get(sha256(rawToken))?.revokedReason).toBe('ROTATED');
  });

  it('rotates atomically: a failed insert rolls the revocation back', async () => {
    const userId = await makeUser();
    const { rawToken } = await createRefreshToken(userId, db);

    // Fail any new refresh_tokens insert for this user only. `userId` comes from gen_random_uuid()
    // in Postgres, and DDL can't take bind parameters, so check its shape before inlining.
    expect(userId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    await db.execute(
      sql.raw(`
      CREATE OR REPLACE FUNCTION realdb_fail_refresh_insert() RETURNS trigger AS $fn$
      BEGIN
        RAISE EXCEPTION 'realdb injected failure' USING ERRCODE = 'P0001';
      END;
      $fn$ LANGUAGE plpgsql
    `),
    );
    await db.execute(
      sql.raw(`
      CREATE TRIGGER realdb_fail_refresh_insert
        BEFORE INSERT ON refresh_tokens
        FOR EACH ROW WHEN (NEW.user_id = '${userId}')
        EXECUTE FUNCTION realdb_fail_refresh_insert()
    `),
    );

    try {
      const err = await rotateRefreshToken(rawToken).catch((e: unknown) => e);
      expect(pgErrorCode(err)).toBe('P0001');
    } finally {
      await db.execute(
        sql.raw('DROP TRIGGER IF EXISTS realdb_fail_refresh_insert ON refresh_tokens'),
      );
      await db.execute(sql.raw('DROP FUNCTION IF EXISTS realdb_fail_refresh_insert()'));
    }

    const rows = await tokensOf(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.revokedAt).toBeNull();
    expect(rows[0]!.revokedReason).toBeNull();
    // The old token still works once the fault is gone.
    await expect(rotateRefreshToken(rawToken)).resolves.toBeDefined();
  });

  it('signs the new access token with the current database role', async () => {
    const userId = await makeUser();
    const { rawToken } = await createRefreshToken(userId, db);
    await db.update(users).set({ role: 'ADMIN' }).where(eq(users.id, userId));

    const result = await rotateRefreshToken(rawToken);

    expect(result.user.role).toBe('ADMIN');
  });

  it('rejects an expired token without revoking it, and an unknown token as invalid', async () => {
    const userId = await makeUser();
    const rawToken = `expired-${randomUUID()}`;
    await db.insert(refreshTokens).values({
      userId,
      tokenHash: sha256(rawToken),
      expiresAt: new Date(Date.now() - 1000),
    });

    await expect(rotateRefreshToken(rawToken)).rejects.toThrow('Refresh token expired');
    await expect(rotateRefreshToken(`unknown-${randomUUID()}`)).rejects.toThrow(
      'Invalid refresh token',
    );

    const rows = await tokensOf(userId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.revokedAt).toBeNull();
  });
});
