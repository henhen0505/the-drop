import { describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/config', () => ({
  config: { submissions: { promoterAutoPublishAfter: 3 } },
}));

import { config } from '../../../../src/config';
import { adminAuditLog } from '../../../../src/db/schema/admin';
import { promoterApplications } from '../../../../src/db/schema/promoter-applications';
import { users } from '../../../../src/db/schema/users';
import {
  DIRECT_GRANT_NOTE,
  getPromoterVetting,
  setUserRole,
} from '../../../../src/modules/users/role.service';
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

  it('reads the actor first without a lock, then locks the target FOR UPDATE, then writes, then looks for a pending application', async () => {
    const { tx, ops } = fake('ADMIN', { id: TARGET, role: 'USER' });

    await setUserRole(tx, ADMIN, TARGET, 'PROMOTER', {});

    expect(ops.map((op) => op.root)).toEqual(['select', 'select', 'update', 'insert', 'select']);
    expect(tableOf(ops[0]!)).toBe(users);
    expect(ops[0]!.steps.some((s) => s.name === 'for')).toBe(false);
    expect(tableOf(ops[1]!)).toBe(users);
    expect(ops[1]!.steps.find((s) => s.name === 'for')?.args[0]).toBe('update');
    expect(whereOf(ops[1], dialect).params).toContain(TARGET);
    expect(whereOf(ops[0], dialect).params).toContain(ADMIN);
  });
});

describe('setUserRole: closing a pending application on a direct grant', () => {
  const forOf = (op: { steps: { name: string; args: unknown[] }[] }) =>
    op.steps.find((s) => s.name === 'for')?.args[0];

  it('locks the pending application after the user row, then marks it APPROVED with reviewed_at set', async () => {
    const { tx, ops } = createFakeTx([
      [{ role: 'ADMIN' }],
      [{ id: TARGET, role: 'USER' }],
      [],
      [],
      [{ id: 'app-1', organizationName: 'Warehouse Nights' }],
    ]);

    await setUserRole(tx, ADMIN, TARGET, 'PROMOTER', {});

    expect(ops.map((op) => op.root)).toEqual([
      'select',
      'select',
      'update',
      'insert',
      'select',
      'update',
      'insert',
    ]);
    const lock = ops[4]!;
    expect(tableOf(lock)).toBe(promoterApplications);
    expect(forOf(lock)).toBe('update');
    const where = whereOf(lock, dialect);
    expect(where.params).toContain(TARGET);
    expect(where.params).toContain('PENDING');

    const close = updatesOf(ops, promoterApplications);
    expect(close).toHaveLength(1);
    const set = stepArg(close[0]!, 'set') as Record<string, unknown>;
    expect(set).toMatchObject({
      status: 'APPROVED',
      reviewedBy: ADMIN,
      reviewNotes: DIRECT_GRANT_NOTE,
    });
    // The review CHECK needs reviewed_at for every non-PENDING row.
    expect(set.reviewedAt).toBeDefined();
    expect(whereOf(close[0], dialect).params).toContain('app-1');

    const audits = insertsInto(ops, adminAuditLog).map((op) => stepArg(op, 'values'));
    expect(audits).toHaveLength(2);
    expect(audits[1]).toEqual({
      adminId: ADMIN,
      action: 'promoter_application_approved',
      targetType: 'promoter_application',
      targetId: 'app-1',
      details: {
        userId: TARGET,
        organizationName: 'Warehouse Nights',
        reviewNotes: DIRECT_GRANT_NOTE,
        directGrant: true,
      },
    });
  });

  it('does nothing extra when the user has no pending application', async () => {
    const { tx, ops } = fake('ADMIN', { id: TARGET, role: 'USER' });

    await setUserRole(tx, ADMIN, TARGET, 'PROMOTER', {});

    expect(updatesOf(ops, promoterApplications)).toHaveLength(0);
    expect(ops.filter((op) => tableOf(op) === promoterApplications)).toHaveLength(1);
  });

  it('is skipped on the review path: with an applicationId it never reads or writes applications', async () => {
    const { tx, ops } = createFakeTx([
      [{ role: 'ADMIN' }],
      [{ id: TARGET, role: 'USER' }],
      [],
      [],
      [{ id: 'app-1' }],
    ]);

    await setUserRole(tx, ADMIN, TARGET, 'PROMOTER', { applicationId: 'app-1' });

    expect(ops.filter((op) => tableOf(op) === promoterApplications)).toHaveLength(0);
    expect(ops.map((op) => op.root)).toEqual(['select', 'select', 'update', 'insert']);
  });

  it('is skipped for a demotion and for an idempotent no-op grant', async () => {
    const demote = fake('ADMIN', { id: TARGET, role: 'PROMOTER' });
    await setUserRole(demote.tx, ADMIN, TARGET, 'USER', {});
    expect(demote.ops.filter((op) => tableOf(op) === promoterApplications)).toHaveLength(0);

    const noop = fake('ADMIN', { id: TARGET, role: 'PROMOTER' });
    await setUserRole(noop.tx, ADMIN, TARGET, 'PROMOTER', {});
    expect(noop.ops.filter((op) => tableOf(op) === promoterApplications)).toHaveLength(0);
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
