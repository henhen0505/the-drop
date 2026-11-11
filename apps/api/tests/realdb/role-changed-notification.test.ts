import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, like, or, sql } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { notifications } from '../../src/db/schema/notifications';
import { users } from '../../src/db/schema/users';
import { dedupKeys } from '../../src/modules/notifications/notification-keys';
import { scanRoleChanges } from '../../src/modules/notifications/notification-triggers';
import { setUserRole } from '../../src/modules/users/role.service';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). The scan reads every user, so
// assertions look only at the rows of users created here. Every row is deleted afterwards.

const userIds: string[] = [];

async function makeUser(
  role: 'USER' | 'PROMOTER' | 'ADMIN',
  overrides: Partial<typeof users.$inferInsert> = {},
): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(users)
    .values({
      email: `realdb-${tag}@example.test`,
      displayName: `realdb-user-${tag}`,
      role,
      ...overrides,
    })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert returned no row');
  userIds.push(row.id);
  return row.id;
}

async function userRow(id: string) {
  const [row] = await db.select().from(users).where(eq(users.id, id));
  if (!row) throw new Error('user vanished');
  return row;
}

async function roleNotifications(userId: string) {
  return db
    .select()
    .from(notifications)
    .where(and(eq(notifications.userId, userId), like(notifications.dedupKey, 'ROLE_CHANGED:%')));
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function change(admin: string, target: string, role: 'USER' | 'PROMOTER') {
  return db.transaction((tx) => setUserRole(tx, admin, target, role, { reason: 'realdb' }));
}

afterEach(async () => {
  const ids = userIds.splice(0);
  if (ids.length === 0) return;
  // notifications cascade with the user; the audit log does not.
  await db
    .delete(adminAuditLog)
    .where(or(inArray(adminAuditLog.adminId, ids), inArray(adminAuditLog.targetId, ids)));
  await db.delete(users).where(inArray(users.id, ids));
});

afterAll(async () => {
  await pool.end();
});

describe('ROLE_CHANGED notification against real Postgres', () => {
  it('accepts the new enum value after migration', async () => {
    const user = await makeUser('USER');
    const [row] = await db
      .insert(notifications)
      .values({
        userId: user,
        type: 'ROLE_CHANGED',
        dedupKey: `ROLE_CHANGED:${user}:x`,
        title: 't',
      })
      .returning({ type: notifications.type });
    expect(row?.type).toBe('ROLE_CHANGED');
  });

  it('notifies a user promoted through setUserRole exactly once, with the builder key', async () => {
    const admin = await makeUser('ADMIN');
    const target = await makeUser('USER');
    await change(admin, target, 'PROMOTER');

    await scanRoleChanges();

    const rows = await roleNotifications(target);
    expect(rows).toHaveLength(1);
    const { roleChangedAt } = await userRow(target);
    expect(roleChangedAt).not.toBeNull();
    expect(rows[0]).toMatchObject({
      type: 'ROLE_CHANGED',
      title: "You're now a promoter on The Drop",
      dedupKey: dedupKeys.ROLE_CHANGED({
        userId: target,
        roleChangedAt: roleChangedAt!,
        role: 'PROMOTER',
      }).dedupKey,
      data: { role: 'PROMOTER' },
    });
    expect(rows[0]?.body).toMatch(/publish automatically\.$/);
  });

  it('creates no second row when the scan runs twice', async () => {
    const admin = await makeUser('ADMIN');
    const target = await makeUser('USER');
    await change(admin, target, 'PROMOTER');

    await scanRoleChanges();
    await scanRoleChanges();

    expect(await roleNotifications(target)).toHaveLength(1);
  });

  it('ignores a role change older than 24 hours', async () => {
    const target = await makeUser('PROMOTER', {
      roleChangedAt: sql`now() - interval '25 hours'` as never,
    });

    await scanRoleChanges();

    expect(await roleNotifications(target)).toHaveLength(0);
  });

  it('never notifies an ADMIN, even with a recent role_changed_at', async () => {
    const adminUser = await makeUser('ADMIN', { roleChangedAt: sql`now()` as never });

    await scanRoleChanges();

    expect(await roleNotifications(adminUser)).toHaveLength(0);
  });

  it('notifies only the latest state when promote and demote land before one scan', async () => {
    const admin = await makeUser('ADMIN');
    const target = await makeUser('USER');
    await change(admin, target, 'PROMOTER');
    await change(admin, target, 'USER');

    await scanRoleChanges();

    const rows = await roleNotifications(target);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      title: 'Your promoter access was removed',
      body: 'New submissions will be reviewed before they go live.',
      data: { role: 'USER' },
    });
  });

  it('sends a second notification for a later change, keyed by the latest timestamp', async () => {
    const admin = await makeUser('ADMIN');
    const target = await makeUser('USER');
    await change(admin, target, 'PROMOTER');
    await scanRoleChanges();
    const first = await userRow(target);
    // role_changed_at is the transaction start time, so wait for a later millisecond before the next change.
    await sleep(5);
    await change(admin, target, 'USER');
    const second = await userRow(target);
    expect(second.roleChangedAt!.getTime()).toBeGreaterThan(first.roleChangedAt!.getTime());
    await scanRoleChanges();

    const rows = await roleNotifications(target);
    expect(rows).toHaveLength(2);
    const keyOf = (d: Date, role: 'USER' | 'PROMOTER') =>
      dedupKeys.ROLE_CHANGED({ userId: target, roleChangedAt: d, role }).dedupKey;
    expect(rows.find((r) => r.dedupKey === keyOf(first.roleChangedAt!, 'PROMOTER'))).toMatchObject({
      title: "You're now a promoter on The Drop",
      data: { role: 'PROMOTER' },
    });
    expect(rows.find((r) => r.dedupKey === keyOf(second.roleChangedAt!, 'USER'))).toMatchObject({
      title: 'Your promoter access was removed',
      data: { role: 'USER' },
    });
  });

  it('notifies an opposite role change that keeps the same role_changed_at', async () => {
    const admin = await makeUser('ADMIN');
    const target = await makeUser('USER');
    await change(admin, target, 'PROMOTER');
    await scanRoleChanges();
    expect(await roleNotifications(target)).toHaveLength(1);

    // Same stored value, so the timestamp part of the key is identical; only the role differs.
    await db.execute(
      sql`update users set role = 'USER', role_changed_at = role_changed_at where id = ${target}`,
    );
    const { roleChangedAt } = await userRow(target);
    await scanRoleChanges();

    const rows = await roleNotifications(target);
    expect(rows).toHaveLength(2);
    const keyOf = (role: 'USER' | 'PROMOTER') =>
      dedupKeys.ROLE_CHANGED({ userId: target, roleChangedAt: roleChangedAt!, role }).dedupKey;
    expect(rows.find((r) => r.dedupKey === keyOf('PROMOTER'))).toMatchObject({
      title: "You're now a promoter on The Drop",
      data: { role: 'PROMOTER' },
    });
    expect(rows.find((r) => r.dedupKey === keyOf('USER'))).toMatchObject({
      title: 'Your promoter access was removed',
      body: 'New submissions will be reviewed before they go live.',
      data: { role: 'USER' },
    });
  });

  it('skips an infinity role_changed_at without failing the scan', async () => {
    const admin = await makeUser('ADMIN');
    const promoted = await makeUser('USER');
    const odd = await makeUser('PROMOTER', {
      roleChangedAt: sql`'infinity'::timestamptz` as never,
    });
    await change(admin, promoted, 'PROMOTER');

    await expect(scanRoleChanges()).resolves.toBeGreaterThanOrEqual(1);

    expect(await roleNotifications(odd)).toHaveLength(0);
    expect(await roleNotifications(promoted)).toHaveLength(1);
  });
});
