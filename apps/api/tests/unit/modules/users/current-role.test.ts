import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn() },
}));

import { db } from '../../../../src/db/client';
import { users } from '../../../../src/db/schema/users';
import { getCurrentRole } from '../../../../src/modules/users/current-role';
import { installFakeDb, stepArg, tableOf, whereOf } from '../../../helpers/fake-db';

const dialect = new PgDialect();

describe('getCurrentRole', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it('selects users.role by primary key with limit 1', async () => {
    const { ops } = installFakeDb(db as never, [[{ role: 'ADMIN' }]]);

    await getCurrentRole('user-1');

    expect(ops).toHaveLength(1);
    const op = ops[0]!;
    expect(op.root).toBe('select');
    expect(Object.keys(stepArg(op, 'select') as object)).toEqual(['role']);
    expect(tableOf(op)).toBe(users);
    const where = whereOf(op, dialect);
    expect(where.sql).toContain('"id"');
    expect(where.params).toEqual(['user-1']);
    expect(stepArg(op, 'limit')).toBe(1);
  });

  it('returns the role when a row exists', async () => {
    installFakeDb(db as never, [[{ role: 'PROMOTER' }]]);

    await expect(getCurrentRole('user-1')).resolves.toBe('PROMOTER');
  });

  it('returns null when no row exists', async () => {
    installFakeDb(db as never, [[]]);

    await expect(getCurrentRole('gone')).resolves.toBeNull();
  });
});
