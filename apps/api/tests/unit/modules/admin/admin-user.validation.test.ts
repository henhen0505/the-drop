import { describe, expect, it } from 'vitest';
import {
  getAdminUserSchema,
  listAdminUsersSchema,
  setUserRoleSchema,
} from '../../../../src/modules/admin/admin-user.validation';

const ID = '550e8400-e29b-41d4-a716-446655440000';

describe('listAdminUsersSchema.query', () => {
  it('accepts an empty query', () => {
    expect(listAdminUsersSchema.query.parse({})).toEqual({});
  });

  it('trims q, coerces limit and accepts any real role', () => {
    expect(
      listAdminUsersSchema.query.parse({ q: '  alex ', role: 'ADMIN', limit: '50', cursor: 'abc' }),
    ).toEqual({ q: 'alex', role: 'ADMIN', limit: 50, cursor: 'abc' });
  });

  it('rejects a blank or over-long q, an unknown role and a bad limit', () => {
    expect(listAdminUsersSchema.query.safeParse({ q: '   ' }).success).toBe(false);
    expect(listAdminUsersSchema.query.safeParse({ q: 'a'.repeat(101) }).success).toBe(false);
    expect(listAdminUsersSchema.query.safeParse({ role: 'OWNER' }).success).toBe(false);
    expect(listAdminUsersSchema.query.safeParse({ limit: '0' }).success).toBe(false);
    expect(listAdminUsersSchema.query.safeParse({ limit: '101' }).success).toBe(false);
    expect(listAdminUsersSchema.query.safeParse({ limit: '1.5' }).success).toBe(false);
  });

  it('rejects a repeated q (array) instead of picking one', () => {
    expect(listAdminUsersSchema.query.safeParse({ q: ['a', 'b'] }).success).toBe(false);
  });
});

describe('getAdminUserSchema.params', () => {
  it('requires a uuid', () => {
    expect(getAdminUserSchema.params.safeParse({ id: ID }).success).toBe(true);
    expect(getAdminUserSchema.params.safeParse({ id: 'nope' }).success).toBe(false);
  });
});

describe('setUserRoleSchema', () => {
  it('requires a uuid id', () => {
    expect(setUserRoleSchema.params.safeParse({ id: 'nope' }).success).toBe(false);
  });

  it('accepts USER and PROMOTER with an optional trimmed reason', () => {
    expect(setUserRoleSchema.body.parse({ role: 'PROMOTER' })).toEqual({ role: 'PROMOTER' });
    expect(setUserRoleSchema.body.parse({ role: 'USER', reason: '  left the crew ' })).toEqual({
      role: 'USER',
      reason: 'left the crew',
    });
  });

  it('rejects ADMIN rather than ignoring it', () => {
    expect(setUserRoleSchema.body.safeParse({ role: 'ADMIN' }).success).toBe(false);
    expect(setUserRoleSchema.body.safeParse({ role: 'admin' }).success).toBe(false);
  });

  it('rejects a missing role, a blank or over-long reason', () => {
    expect(setUserRoleSchema.body.safeParse({}).success).toBe(false);
    expect(setUserRoleSchema.body.safeParse({ role: 'USER', reason: '  ' }).success).toBe(false);
    expect(
      setUserRoleSchema.body.safeParse({ role: 'USER', reason: 'a'.repeat(501) }).success,
    ).toBe(false);
    expect(
      setUserRoleSchema.body.safeParse({ role: 'USER', reason: 'a'.repeat(500) }).success,
    ).toBe(true);
  });
});
