import { describe, expect, it } from 'vitest';
import { adminAuditLog } from '../../../../src/db/schema/admin';
import { logAdminAction, logAdminActions } from '../../../../src/modules/admin/audit';
import { createFakeTx, insertsInto, stepArg } from '../../../helpers/fake-db';

describe('logAdminAction', () => {
  it('inserts one audit row with the actor, action, target and details', async () => {
    const { tx, ops } = createFakeTx();

    await logAdminAction(tx, {
      adminId: 'admin-1',
      action: 'update_event',
      targetType: 'event',
      targetId: 'evt-1',
      details: { changes: { title: { from: 'a', to: 'b' } } },
    });

    const inserts = insertsInto(ops, adminAuditLog);
    expect(inserts).toHaveLength(1);
    expect(stepArg(inserts[0]!, 'values')).toEqual({
      adminId: 'admin-1',
      action: 'update_event',
      targetType: 'event',
      targetId: 'evt-1',
      details: { changes: { title: { from: 'a', to: 'b' } } },
    });
  });

  it('stores null details when there are none', async () => {
    const { tx, ops } = createFakeTx();

    await logAdminAction(tx, {
      adminId: 'admin-1',
      action: 'x',
      targetType: 'event',
      targetId: 'evt-1',
    });

    expect(stepArg(insertsInto(ops, adminAuditLog)[0]!, 'values')).toMatchObject({ details: null });
  });

  it('writes through the transaction it is given, not the global connection', async () => {
    const { tx, ops } = createFakeTx();

    await logAdminAction(tx, { adminId: 'a', action: 'x', targetType: 't', targetId: 'id' });

    expect(ops).toHaveLength(1);
    expect(ops[0]?.root).toBe('insert');
  });
});

describe('logAdminActions', () => {
  it('inserts every entry in one statement, normalizing missing details to null', async () => {
    const { tx, ops } = createFakeTx();

    await logAdminActions(tx, [
      { adminId: 'a', action: 'x', targetType: 'report', targetId: 'r1', details: { k: 1 } },
      { adminId: 'a', action: 'x', targetType: 'report', targetId: 'r2' },
    ]);

    const inserts = insertsInto(ops, adminAuditLog);
    expect(inserts).toHaveLength(1);
    expect(stepArg(inserts[0]!, 'values')).toEqual([
      { adminId: 'a', action: 'x', targetType: 'report', targetId: 'r1', details: { k: 1 } },
      { adminId: 'a', action: 'x', targetType: 'report', targetId: 'r2', details: null },
    ]);
  });

  it('runs no statement for an empty list', async () => {
    const { tx, ops } = createFakeTx();

    await logAdminActions(tx, []);

    expect(ops).toHaveLength(0);
  });
});
