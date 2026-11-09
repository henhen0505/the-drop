import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/config', () => ({
  config: { submissions: { promoterAutoPublishAfter: 3 } },
}));

import { config } from '../../../../src/config';
import { adminAuditLog } from '../../../../src/db/schema/admin';
import { users } from '../../../../src/db/schema/users';
import { getPromoterVetting, setUserRole } from '../../../../src/modules/users/role.service';
import { ForbiddenError, NotFoundError, ValidationError } from '../../../../src/utils/errors';
import {
  createFakeTx,
  insertsInto,
  stepArg,
  tableOf,
  updatesOf,
  whereOf,
} from '../../../helpers/fake-db';

const dialect = new PgDialect();
const ADMIN = 'admin-1';
const TARGET = 'user-2';

/** Queue order inside setUserRole: actor read, then the locked target read. */
function fake(actorRole: string | null, target: { id: string; role: string } | null) {
  return createFakeTx([actorRole === null ? [] : [{ role: actorRole }], target ? [target] : []]);
}

describe('setUserRole', () => {
  it('403s when the actor is not an ADMIN in the database, before touching the target', async () => {
    const { tx, ops } = fake('USER', { id: TARGET, role: 'USER' });

    await expect(setUserRole(tx, ADMIN, TARGET, 'PROMOTER', {})).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(ops).toHaveLength(1);
  });

  it('403s when the actor row is gone', async () => {
    const { tx } = fake(null, { id: TARGET, role: 'USER' });
    await expect(setUserRole(tx, ADMIN, TARGET, 'PROMOTER', {})).rejects.toBeInstanceOf(
      ForbiddenError,
    );
  });

  it('404s when the target does not exist', async () => {
    const { tx, ops } = fake('ADMIN', null);

    await expect(setUserRole(tx, ADMIN, TARGET, 'PROMOTER', {})).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(updatesOf(ops, users)).toHaveLength(0);
  });

  it('403s when the target is the actor, and writes nothing', async () => {
    const { tx, ops } = fake('ADMIN', { id: ADMIN, role: 'ADMIN' });

    await expect(setUserRole(tx, ADMIN, ADMIN, 'USER', {})).rejects.toThrow(
      'You cannot change your own role',
    );
    expect(updatesOf(ops, users)).toHaveLength(0);
    expect(insertsInto(ops, adminAuditLog)).toHaveLength(0);
  });

  it('403s on self when the route id is an upper-case spelling of the actor id', async () => {
    const actor = '3f1c2d4e-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
    // The DB returns the canonical lower-case id; the role is USER so only the self check can stop it.
    const { tx, ops } = fake('ADMIN', { id: actor, role: 'USER' });

    await expect(setUserRole(tx, actor, actor.toUpperCase(), 'PROMOTER', {})).rejects.toThrow(
      'You cannot change your own role',
    );
    expect(updatesOf(ops, users)).toHaveLength(0);
    expect(insertsInto(ops, adminAuditLog)).toHaveLength(0);
  });

  it('403s when the target is an ADMIN, for either direction, and writes nothing', async () => {
    for (const role of ['USER', 'PROMOTER'] as const) {
      const { tx, ops } = fake('ADMIN', { id: TARGET, role: 'ADMIN' });
      await expect(setUserRole(tx, ADMIN, TARGET, role, {})).rejects.toBeInstanceOf(ForbiddenError);
      expect(updatesOf(ops, users)).toHaveLength(0);
      expect(insertsInto(ops, adminAuditLog)).toHaveLength(0);
    }
  });

  it('refuses to write ADMIN even if a caller bypasses the type', async () => {
    const { tx, ops } = fake('ADMIN', { id: TARGET, role: 'USER' });

    await expect(setUserRole(tx, ADMIN, TARGET, 'ADMIN' as never, {})).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(ops).toHaveLength(0);
  });

  it('is a no-op when the target already has the role: no update, no audit row', async () => {
    const { tx, ops } = fake('ADMIN', { id: TARGET, role: 'PROMOTER' });

    await expect(setUserRole(tx, ADMIN, TARGET, 'PROMOTER', {})).resolves.toEqual({
      changed: false,
    });
    expect(updatesOf(ops, users)).toHaveLength(0);
    expect(insertsInto(ops, adminAuditLog)).toHaveLength(0);
  });

  it('promotes: sets role and roleChangedAt, and audits from/to/reason', async () => {
    const { tx, ops } = fake('ADMIN', { id: TARGET, role: 'USER' });

    await expect(
      setUserRole(tx, ADMIN, TARGET, 'PROMOTER', { reason: 'Runs Warehouse Nights' }),
    ).resolves.toEqual({ changed: true });

    const update = updatesOf(ops, users);
    expect(update).toHaveLength(1);
    const set = stepArg(update[0]!, 'set') as Record<string, unknown>;
    expect(set.role).toBe('PROMOTER');
    expect(set.roleChangedAt).toBeDefined();
    expect(set.updatedAt).toBeDefined();
    expect(whereOf(update[0], dialect).params).toContain(TARGET);

    const audit = insertsInto(ops, adminAuditLog);
    expect(audit).toHaveLength(1);
    expect(stepArg(audit[0]!, 'values')).toEqual({
      adminId: ADMIN,
      action: 'change_role',
      targetType: 'user',
      targetId: TARGET,
      details: {
        from: 'USER',
        to: 'PROMOTER',
        reason: 'Runs Warehouse Nights',
        applicationId: null,
      },
    });
  });

  it('demotes the same way and records the application id when given', async () => {
    const { tx, ops } = fake('ADMIN', { id: TARGET, role: 'PROMOTER' });

    await setUserRole(tx, ADMIN, TARGET, 'USER', { applicationId: 'app-1' });

    expect((stepArg(updatesOf(ops, users)[0]!, 'set') as Record<string, unknown>).role).toBe(
      'USER',
    );
    expect(stepArg(insertsInto(ops, adminAuditLog)[0]!, 'values')).toMatchObject({
      details: { from: 'PROMOTER', to: 'USER', reason: null, applicationId: 'app-1' },
    });
  });

  it('reads the actor first without a lock, then locks the target FOR UPDATE, then writes', async () => {
    const { tx, ops } = fake('ADMIN', { id: TARGET, role: 'USER' });

    await setUserRole(tx, ADMIN, TARGET, 'PROMOTER', {});

    expect(ops.map((op) => op.root)).toEqual(['select', 'select', 'update', 'insert']);
    expect(tableOf(ops[0]!)).toBe(users);
    expect(ops[0]!.steps.some((s) => s.name === 'for')).toBe(false);
    expect(tableOf(ops[1]!)).toBe(users);
    expect(ops[1]!.steps.find((s) => s.name === 'for')?.args[0]).toBe('update');
    expect(whereOf(ops[1], dialect).params).toContain(TARGET);
    expect(whereOf(ops[0], dialect).params).toContain(ADMIN);
  });
});

describe('getPromoterVetting', () => {
  it('skips the date filter when roleChangedAt is null (all history)', async () => {
    const { tx, ops } = createFakeTx([[{ reviewed: 3 }]]);

    const result = await getPromoterVetting(tx, { userId: 'u1', roleChangedAt: null });

    expect(result).toEqual({ threshold: 3, approvedSincePromotion: 3, vetted: true });
    expect(whereOf(ops[0], dialect).sql).not.toContain('"created_at" >=');
  });

  it('counts only submissions created since the promotion when roleChangedAt is set', async () => {
    const since = new Date('2026-10-01T00:00:00Z');
    const { tx, ops } = createFakeTx([[{ reviewed: 2 }]]);

    const result = await getPromoterVetting(tx, { userId: 'u1', roleChangedAt: since });

    expect(result).toEqual({ threshold: 3, approvedSincePromotion: 2, vetted: false });
    const where = whereOf(ops[0], dialect);
    expect(where.sql).toContain('"created_at" >=');
    expect(where.params).toContain(since.toISOString());
  });

  it('is vetted without a query when the threshold is 0', async () => {
    const original = config.submissions.promoterAutoPublishAfter;
    config.submissions.promoterAutoPublishAfter = 0;
    try {
      const { tx, ops } = createFakeTx();
      const result = await getPromoterVetting(tx, { userId: 'u1', roleChangedAt: null });
      expect(result).toEqual({ threshold: 0, approvedSincePromotion: 0, vetted: true });
      expect(ops).toHaveLength(0);
    } finally {
      config.submissions.promoterAutoPublishAfter = original;
    }
  });
});
