import { describe, expect, it } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import { acquireUserSessionLock } from '../../../../src/modules/auth/session-lock';
import { ServiceUnavailableError } from '../../../../src/utils/errors';
import { createFakeTx } from '../../../helpers/fake-db';

const USER_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('acquireUserSessionLock', () => {
  it('takes the two-int advisory transaction lock keyed on class 7331002 and the user id', async () => {
    const { tx, ops } = createFakeTx([[]]);

    await acquireUserSessionLock(tx, USER_ID);

    expect(ops).toHaveLength(1);
    const { sql, params } = new PgDialect().sqlToQuery(ops[0]!.steps[0]!.args[0] as never);
    expect(sql).toBe('select pg_advisory_xact_lock($1::int, hashtext($2::uuid::text))');
    expect(params).toEqual([7331002, USER_ID]);
  });

  it('maps a lock_timeout (55P03) while waiting to a 503', async () => {
    const { tx } = createFakeTx([], () =>
      Promise.reject(Object.assign(new Error('lock timeout'), { code: '55P03' })),
    );
    await expect(acquireUserSessionLock(tx, USER_ID)).rejects.toBeInstanceOf(
      ServiceUnavailableError,
    );
  });

  it('rethrows any other error unchanged', async () => {
    const boom = Object.assign(new Error('deadlock'), { code: '40P01' });
    const { tx } = createFakeTx([], () => Promise.reject(boom));
    await expect(acquireUserSessionLock(tx, USER_ID)).rejects.toBe(boom);
  });
});
