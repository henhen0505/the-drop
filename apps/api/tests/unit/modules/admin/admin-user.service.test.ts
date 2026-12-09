import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('../../../../src/config', () => ({
  config: { logging: { pretty: false }, submissions: { promoterAutoPublishAfter: 3 } },
}));
// createSignInLink (not under test here) reaches the auth module, which reads the throttle secret at import.
vi.mock('../../../../src/modules/auth/device-enrolment.service', () => ({
  createEnrolment: vi.fn(),
}));

import { db } from '../../../../src/db/client';
import { adminAuditLog } from '../../../../src/db/schema/admin';
import { users } from '../../../../src/db/schema/users';
import {
  getAdminUser,
  listAdminUsers,
  updateUserRole,
} from '../../../../src/modules/admin/admin-user.service';
import { ConflictError, ForbiddenError, NotFoundError } from '../../../../src/utils/errors';
import { encodeCursor } from '../../../../src/utils/pagination';
import {
  insertsInto,
  installFakeDb,
  stepArg,
  tableOf,
  updatesOf,
  whereOf,
} from '../../../helpers/fake-db';

const dialect = new PgDialect();
const ADMIN = 'admin-1';
const TARGET = '11111111-1111-4111-8111-111111111111';

function userRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: TARGET,
    email: 'alex@example.com',
    displayName: 'Alex',
    avatarUrl: null,
    role: 'USER',
    emailVerified: true,
    createdAt: new Date('2026-09-01T00:00:00Z'),
    roleChangedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('listAdminUsers', () => {
  it('returns the page and a cursor when there are more rows', async () => {
    const rows = [
      userRow({ id: 'a', createdAt: new Date('2026-09-03T00:00:00Z') }),
      userRow({ id: 'b', createdAt: new Date('2026-09-02T00:00:00Z') }),
      userRow({ id: 'c', createdAt: new Date('2026-09-01T00:00:00Z') }),
    ];
    installFakeDb(db as never, [rows]);

    const result = await listAdminUsers({ limit: 2 });

    expect(result.data.map((r) => r.id)).toEqual(['a', 'b']);
    expect(result.cursor).toBe(encodeCursor({ createdAt: '2026-09-02T00:00:00.000Z', id: 'b' }));
  });

  it('returns a null cursor on the last page', async () => {
    installFakeDb(db as never, [[userRow()]]);
    expect((await listAdminUsers({})).cursor).toBeNull();
  });

  it('never selects password_hash or google_id for the list', async () => {
    const { ops } = installFakeDb(db as never, [[]]);
    await listAdminUsers({});
    const projection = Object.keys(ops[0]!.steps[0]!.args[0] as object);
    expect(projection).not.toContain('passwordHash');
    expect(projection).not.toContain('googleId');
  });

  it('LIKE-escapes q so %, _ and backslash match literally', async () => {
    const { ops } = installFakeDb(db as never, [[]]);

    await listAdminUsers({ q: '50%_off\\' });

    const where = whereOf(ops[0], dialect);
    expect(where.sql).toContain('ilike');
    expect(where.params).toEqual(['%50\\%\\_off\\\\%', '%50\\%\\_off\\\\%']);
  });

  it('filters by role and applies the keyset cursor', async () => {
    const { ops } = installFakeDb(db as never, [[]]);
    const cursor = encodeCursor({
      createdAt: '2026-09-02T00:00:00.000Z',
      id: '22222222-2222-4222-8222-222222222222',
    });

    await listAdminUsers({ role: 'PROMOTER', cursor });

    const where = whereOf(ops[0], dialect);
    expect(where.params).toContain('PROMOTER');
    expect(where.params).toContain('2026-09-02T00:00:00.000Z');
    expect(where.sql).toContain('::timestamptz');
  });

  it('rejects a malformed cursor with a 400 before querying', async () => {
    const { ops } = installFakeDb(db as never, [[]]);
    await expect(listAdminUsers({ cursor: 'garbage' })).rejects.toMatchObject({ statusCode: 400 });
    expect(ops).toHaveLength(0);
  });
});

describe('getAdminUser', () => {
  it('404s when the user does not exist', async () => {
    installFakeDb(db as never, [[]]);
    await expect(getAdminUser(TARGET)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('derives authMethods as booleans and never returns the hash or google id', async () => {
    installFakeDb(db as never, [
      [userRow({ passwordHash: '$argon2id$secret', googleId: null })],
      [],
      [],
    ]);

    const detail = await getAdminUser(TARGET);

    expect(detail.authMethods).toEqual({ password: true, google: false });
    expect(JSON.stringify(detail)).not.toContain('argon2id');
    expect(detail).not.toHaveProperty('passwordHash');
    expect(detail).not.toHaveProperty('googleId');
  });

  it('counts submissions by status, defaulting absent statuses to 0, with no vetting for a USER', async () => {
    const { ops } = installFakeDb(db as never, [
      [userRow({ passwordHash: null, googleId: 'g-1' })],
      [
        { status: 'PENDING', total: 1 },
        { status: 'APPROVED', total: 4 },
      ],
      [],
    ]);

    const detail = await getAdminUser(TARGET);

    expect(detail.authMethods).toEqual({ password: false, google: true });
    expect(detail.submissions).toEqual({ pending: 1, approved: 4, rejected: 0, merged: 0 });
    expect(detail.promoterVetting).toBeNull();
    // user, submission counts, role history, latest application, report counts: no vetting query.
    expect(ops).toHaveLength(5);
  });

  it('counts the reports the user filed by status, defaulting absent statuses to 0', async () => {
    const { ops } = installFakeDb(db as never, [
      [userRow({ passwordHash: 'x', googleId: null })],
      [],
      [],
      [],
      [
        { status: 'RESOLVED', total: 3 },
        { status: 'DISMISSED', total: 1 },
      ],
    ]);

    const detail = await getAdminUser(TARGET);

    expect(detail.reports).toEqual({ open: 0, resolved: 3, dismissed: 1 });
    const where = whereOf(ops[4], dialect);
    expect(where.sql).toContain('"event_reports"."reporter_id" =');
    expect(where.params).toEqual([TARGET]);
  });

  it('reports all zeros for a user who filed nothing', async () => {
    installFakeDb(db as never, [[userRow({ passwordHash: 'x', googleId: null })], [], [], [], []]);
    expect((await getAdminUser(TARGET)).reports).toEqual({ open: 0, resolved: 0, dismissed: 0 });
  });

  it('includes the latest promoter application as an applicant view, or null when there is none', async () => {
    const row = {
      id: 'app-1',
      userId: TARGET,
      organizationName: 'Warehouse Nights',
      websiteUrl: 'https://w.example',
      socialUrl: null,
      message: null,
      status: 'REJECTED',
      reviewedBy: ADMIN,
      reviewedAt: new Date('2026-11-02T00:00:00Z'),
      reviewNotes: 'Add a website',
      createdAt: new Date('2026-11-01T00:00:00Z'),
      updatedAt: new Date('2026-11-02T00:00:00Z'),
    };
    const base = [[userRow({ passwordHash: 'x', googleId: null })], [], []];

    const { ops } = installFakeDb(db as never, [...base, [row]]);
    const detail = await getAdminUser(TARGET);
    expect(detail.latestPromoterApplication).toEqual({
      id: 'app-1',
      organizationName: 'Warehouse Nights',
      websiteUrl: 'https://w.example',
      socialUrl: null,
      message: null,
      status: 'REJECTED',
      reviewNotes: 'Add a website',
      reviewedAt: row.reviewedAt,
      createdAt: row.createdAt,
    });
    expect(whereOf(ops[3], dialect).params).toContain(TARGET);

    installFakeDb(db as never, base);
    expect((await getAdminUser(TARGET)).latestPromoterApplication).toBeNull();
  });

  it('includes vetting counted since the promotion for a PROMOTER', async () => {
    const roleChangedAt = new Date('2026-10-01T00:00:00Z');
    const { ops } = installFakeDb(db as never, [
      [userRow({ role: 'PROMOTER', roleChangedAt, passwordHash: 'x', googleId: null })],
      [],
      [{ reviewed: 2 }],
      [],
    ]);

    const detail = await getAdminUser(TARGET);

    expect(detail.promoterVetting).toEqual({
      threshold: 3,
      approvedSincePromotion: 2,
      vetted: false,
    });
    expect(whereOf(ops[2], dialect).params).toContain(roleChangedAt.toISOString());
  });

  it('maps role history newest first with the actor, and skips unreadable audit rows', async () => {
    installFakeDb(db as never, [
      [userRow({ passwordHash: 'x', googleId: null })],
      [],
      [
        {
          details: { from: 'PROMOTER', to: 'USER', reason: 'inactive', applicationId: null },
          changedAt: new Date('2026-10-05T00:00:00Z'),
          adminId: ADMIN,
          adminName: 'Boss',
        },
        {
          details: 'garbage',
          changedAt: new Date('2026-10-04T00:00:00Z'),
          adminId: ADMIN,
          adminName: 'Boss',
        },
        {
          details: { from: 'ADMIN2', to: 'USER' },
          changedAt: new Date(),
          adminId: ADMIN,
          adminName: 'Boss',
        },
        {
          details: { from: 'USER', to: 'PROMOTER', reason: null, applicationId: 'app-1' },
          changedAt: new Date('2026-10-01T00:00:00Z'),
          adminId: ADMIN,
          adminName: null,
        },
      ],
    ]);

    const detail = await getAdminUser(TARGET);

    expect(detail.roleHistory).toEqual([
      {
        from: 'PROMOTER',
        to: 'USER',
        reason: 'inactive',
        applicationId: null,
        changedBy: { id: ADMIN, displayName: 'Boss' },
        changedAt: new Date('2026-10-05T00:00:00Z'),
      },
      {
        from: 'USER',
        to: 'PROMOTER',
        reason: null,
        applicationId: 'app-1',
        changedBy: null,
        changedAt: new Date('2026-10-01T00:00:00Z'),
      },
    ]);
  });

  it('reads only change_role rows for this user, newest first, capped at 20', async () => {
    const { ops } = installFakeDb(db as never, [[userRow()], [], []]);

    await getAdminUser(TARGET);

    const history = ops[2]!;
    expect(tableOf(history)).toBe(adminAuditLog);
    const where = whereOf(history, dialect);
    expect(where.params).toEqual(['change_role', 'user', TARGET]);
    expect(stepArg(history, 'limit')).toBe(20);
  });
});

describe('updateUserRole', () => {
  /**
   * setUserRole's queue (actor, target, update, audit insert, pending-application lookup), then
   * getAdminUser's (user, counts, history, latest application).
   */
  function queue(actorRole: string, targetRole: string) {
    return [
      [{ role: actorRole }],
      [{ id: TARGET, role: targetRole }],
      [],
      [],
      [],
      [userRow({ role: 'PROMOTER', passwordHash: 'x', googleId: null })],
      [],
      [{ reviewed: 0 }],
      [],
    ];
  }

  it('runs the change and its audit row in one transaction, then returns the fresh detail', async () => {
    const { ops } = installFakeDb(db as never, queue('ADMIN', 'USER'));

    const detail = await updateUserRole(ADMIN, TARGET, { role: 'PROMOTER', reason: 'vouched' });

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(detail.role).toBe('PROMOTER');
    expect(updatesOf(ops, users)).toHaveLength(1);
    expect(stepArg(insertsInto(ops, adminAuditLog)[0]!, 'values')).toMatchObject({
      adminId: ADMIN,
      action: 'change_role',
      details: { from: 'USER', to: 'PROMOTER', reason: 'vouched' },
    });
  });

  it('writes nothing for an idempotent no-op but still returns the detail', async () => {
    const { ops } = installFakeDb(db as never, [
      [{ role: 'ADMIN' }],
      [{ id: TARGET, role: 'PROMOTER' }],
      [userRow({ role: 'PROMOTER', passwordHash: 'x', googleId: null })],
      [],
      [{ reviewed: 0 }],
      [],
    ]);

    const detail = await updateUserRole(ADMIN, TARGET, { role: 'PROMOTER' });

    expect(detail.role).toBe('PROMOTER');
    expect(updatesOf(ops, users)).toHaveLength(0);
    expect(insertsInto(ops, adminAuditLog)).toHaveLength(0);
  });

  it('403s for an actor who is no longer ADMIN in the DB and writes nothing', async () => {
    const { ops } = installFakeDb(db as never, queue('USER', 'USER'));

    await expect(updateUserRole(ADMIN, TARGET, { role: 'PROMOTER' })).rejects.toBeInstanceOf(
      ForbiddenError,
    );
    expect(updatesOf(ops, users)).toHaveLength(0);
    expect(insertsInto(ops, adminAuditLog)).toHaveLength(0);
  });

  it('maps a deadlock (40P01, as drizzle wraps it) to a retryable 409', async () => {
    const pgErr = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    vi.mocked(db.transaction).mockRejectedValueOnce(new DrizzleQueryError('update', [], pgErr));

    const err = await updateUserRole(ADMIN, TARGET, { role: 'PROMOTER' }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).message).toMatch(/retry/);
  });

  it('does not swallow other database errors', async () => {
    const boom = new Error('connection lost');
    vi.mocked(db.transaction).mockRejectedValueOnce(boom);
    await expect(updateUserRole(ADMIN, TARGET, { role: 'USER' })).rejects.toBe(boom);
  });
});
