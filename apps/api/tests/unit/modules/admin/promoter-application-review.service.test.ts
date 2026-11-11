import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('../../../../src/config', () => ({
  config: { submissions: { promoterAutoPublishAfter: 3 } },
}));

import { db } from '../../../../src/db/client';
import { adminAuditLog } from '../../../../src/db/schema/admin';
import { promoterApplications } from '../../../../src/db/schema/promoter-applications';
import { users } from '../../../../src/db/schema/users';
import {
  listPromoterApplications,
  reviewPromoterApplication,
} from '../../../../src/modules/admin/promoter-application-review.service';
import { ConflictError, ForbiddenError, NotFoundError } from '../../../../src/utils/errors';
import { decodeCursor } from '../../../../src/utils/pagination';
import {
  insertsInto,
  installFakeDb,
  stepArg,
  tableOf,
  updatesOf,
  type RecordedOp,
} from '../../../helpers/fake-db';

const ADMIN = 'admin-1';
const APP_ID = '11111111-1111-4111-8111-111111111111';
const APPLICANT = '22222222-2222-4222-8222-222222222222';

function applicationRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: APP_ID,
    userId: APPLICANT,
    organizationName: 'Warehouse Nights',
    websiteUrl: 'https://w.example',
    socialUrl: null,
    message: null,
    status: 'PENDING',
    reviewedBy: null,
    reviewedAt: null,
    reviewNotes: null,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-01T00:00:00Z'),
    ...overrides,
  };
}

/** One row of the admin view query (application plus joined applicant and reviewer). */
function viewRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    application: applicationRow(overrides),
    applicantId: APPLICANT,
    applicantEmail: 'alex@example.com',
    applicantName: 'Alex',
    applicantRole: 'USER',
    applicantCreatedAt: new Date('2026-09-01T00:00:00Z'),
    reviewerId: null,
    reviewerName: null,
  };
}

const forOf = (op: RecordedOp) => op.steps.find((s) => s.name === 'for')?.args[0];

/**
 * Queue for a review that reaches the end. Reject: probe, applicant, application, update, then the
 * view (rows, counts). Approve adds setUserRole's actor read, locked target read, role update
 * (its audit insert is an insert, which consumes a queue slot as well).
 */
function rejectQueue(applicantRole = 'USER') {
  return [
    [{ role: 'ADMIN' }], // review actor check
    [{ userId: APPLICANT }],
    [{ id: APPLICANT, role: applicantRole }],
    [applicationRow()],
    [{ id: APP_ID }],
    [],
    [viewRow({ status: 'REJECTED' })],
    [],
  ];
}

function approveQueue(applicantRole = 'USER') {
  return [
    [{ role: 'ADMIN' }], // review actor check
    [{ userId: APPLICANT }],
    [{ id: APPLICANT, role: applicantRole }],
    [applicationRow()],
    [{ role: 'ADMIN' }], // setUserRole: actor
    [{ id: APPLICANT, role: applicantRole }], // setUserRole: locked target
    [], // setUserRole: users update
    [], // setUserRole: change_role audit insert
    [{ id: APP_ID }], // application update returning
    [], // review audit insert
    [viewRow({ status: 'APPROVED' })],
    [],
  ];
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('reviewPromoterApplication lock order', () => {
  it('reads the application unlocked, then locks users, then locks the application', async () => {
    const { ops } = installFakeDb(db as never, rejectQueue());

    await reviewPromoterApplication(APP_ID, ADMIN, { status: 'REJECTED' });

    const [actor, probe, applicant, application] = ops;
    expect(tableOf(actor!)).toBe(users);
    expect(forOf(actor!)).toBeUndefined();
    expect(tableOf(probe!)).toBe(promoterApplications);
    expect(forOf(probe!)).toBeUndefined();
    expect(tableOf(applicant!)).toBe(users);
    expect(forOf(applicant!)).toBe('update');
    expect(tableOf(application!)).toBe(promoterApplications);
    expect(forOf(application!)).toBe('update');
  });

  it('takes the same locks in the same order on the approve path, before any write', async () => {
    const { ops } = installFakeDb(db as never, approveQueue());

    await reviewPromoterApplication(APP_ID, ADMIN, { status: 'APPROVED' });

    const locks = ops
      .map((op, index) => ({ index, table: tableOf(op), lock: forOf(op) }))
      .filter((entry) => entry.lock === 'update');
    // users (review), application (review), users again (setUserRole, a re-lock of a held row).
    expect(locks.map((l) => l.table)).toEqual([users, promoterApplications, users]);
    const firstWrite = ops.findIndex((op) => op.root === 'update' || op.root === 'insert');
    expect(locks.every((l) => l.index < firstWrite)).toBe(true);
  });

  it('re-checks PENDING after locking: a row decided since the unlocked read is a 409 with no writes', async () => {
    const { ops } = installFakeDb(db as never, [
      [{ role: 'ADMIN' }],
      [{ userId: APPLICANT }],
      [{ id: APPLICANT, role: 'USER' }],
      [applicationRow({ status: 'APPROVED', reviewedAt: new Date() })],
    ]);

    await expect(
      reviewPromoterApplication(APP_ID, ADMIN, { status: 'APPROVED' }),
    ).rejects.toBeInstanceOf(ConflictError);

    expect(ops.filter((op) => op.root === 'update' || op.root === 'insert')).toHaveLength(0);
  });

  it('404s when the application does not exist, before locking anything', async () => {
    const { ops } = installFakeDb(db as never, [[{ role: 'ADMIN' }], []]);

    await expect(
      reviewPromoterApplication(APP_ID, ADMIN, { status: 'REJECTED' }),
    ).rejects.toBeInstanceOf(NotFoundError);

    expect(ops).toHaveLength(2);
  });

  it('404s when the application vanishes between the unlocked read and its lock', async () => {
    installFakeDb(db as never, [
      [{ role: 'ADMIN' }],
      [{ userId: APPLICANT }],
      [{ id: APPLICANT, role: 'USER' }],
      [],
    ]);
    await expect(
      reviewPromoterApplication(APP_ID, ADMIN, { status: 'REJECTED' }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });
});

describe('reviewPromoterApplication outcomes', () => {
  it.each(['APPROVED', 'REJECTED'] as const)(
    'a %s decision by an actor demoted in the database gets 403 and writes nothing',
    async (status) => {
      const { ops } = installFakeDb(db as never, [[{ role: 'USER' }]]);

      await expect(reviewPromoterApplication(APP_ID, ADMIN, { status })).rejects.toBeInstanceOf(
        ForbiddenError,
      );

      expect(ops).toHaveLength(1);
      expect(ops.some((op) => op.root === 'update' || op.root === 'insert')).toBe(false);
    },
  );

  it('403s when the actor row is gone', async () => {
    installFakeDb(db as never, [[]]);
    await expect(
      reviewPromoterApplication(APP_ID, ADMIN, { status: 'REJECTED' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('409s when the locked application belongs to a different user than the one locked', async () => {
    const { ops } = installFakeDb(db as never, [
      [{ role: 'ADMIN' }],
      [{ userId: APPLICANT }],
      [{ id: APPLICANT, role: 'USER' }],
      [applicationRow({ userId: 'someone-else' })],
    ]);
    await expect(
      reviewPromoterApplication(APP_ID, ADMIN, { status: 'REJECTED' }),
    ).rejects.toBeInstanceOf(ConflictError);
    expect(ops.some((op) => op.root === 'update' || op.root === 'insert')).toBe(false);
  });

  it.each(['', '   \n'])('stores a blank review note (%j) as null', async (blank) => {
    const { ops } = installFakeDb(db as never, rejectQueue());
    await reviewPromoterApplication(APP_ID, ADMIN, { status: 'REJECTED', reviewNotes: blank });
    const set = stepArg(updatesOf(ops, promoterApplications)[0]!, 'set') as Record<string, unknown>;
    expect(set.reviewNotes).toBeNull();
    expect(stepArg(insertsInto(ops, adminAuditLog)[0]!, 'values')).toMatchObject({
      details: { reviewNotes: null },
    });
  });

  it('approves: grants PROMOTER in the same transaction, tagged with the application id', async () => {
    const { ops } = installFakeDb(db as never, approveQueue());

    const view = await reviewPromoterApplication(APP_ID, ADMIN, {
      status: 'APPROVED',
      reviewNotes: 'Welcome',
    });

    const roleUpdate = updatesOf(ops, users);
    expect(roleUpdate).toHaveLength(1);
    expect(stepArg(roleUpdate[0]!, 'set')).toMatchObject({ role: 'PROMOTER' });

    const audits = insertsInto(ops, adminAuditLog).map((op) => stepArg(op, 'values'));
    expect(audits).toHaveLength(2);
    const approvals = audits.filter(
      (a) => (a as { action: string }).action === 'promoter_application_approved',
    );
    expect(approvals).toHaveLength(1);
    expect((approvals[0] as { details: object }).details).not.toHaveProperty('directGrant');
    expect(audits[0]).toMatchObject({
      action: 'change_role',
      targetId: APPLICANT,
      details: { from: 'USER', to: 'PROMOTER', applicationId: APP_ID },
    });
    expect(audits[1]).toEqual({
      adminId: ADMIN,
      action: 'promoter_application_approved',
      targetType: 'promoter_application',
      targetId: APP_ID,
      details: { userId: APPLICANT, organizationName: 'Warehouse Nights', reviewNotes: 'Welcome' },
    });
    expect(view.status).toBe('APPROVED');
  });

  it('writes the application outcome exactly once, with the reviewer, a server timestamp and the notes', async () => {
    const { ops } = installFakeDb(db as never, approveQueue());

    await reviewPromoterApplication(APP_ID, ADMIN, { status: 'APPROVED', reviewNotes: 'Welcome' });

    const appUpdates = updatesOf(ops, promoterApplications);
    expect(appUpdates).toHaveLength(1);
    const set = stepArg(appUpdates[0]!, 'set') as Record<string, unknown>;
    expect(set).toMatchObject({ status: 'APPROVED', reviewedBy: ADMIN, reviewNotes: 'Welcome' });
    expect(set.reviewedAt).toBeDefined();
  });

  it('does not let the direct-grant auto-close touch the application being approved', async () => {
    const { ops } = installFakeDb(db as never, approveQueue());

    await reviewPromoterApplication(APP_ID, ADMIN, { status: 'APPROVED' });

    // One application select with a lock (the review's own) and one application update.
    const lockedAppSelects = ops.filter(
      (op) => op.root === 'select' && tableOf(op) === promoterApplications && forOf(op),
    );
    expect(lockedAppSelects).toHaveLength(1);
    expect(updatesOf(ops, promoterApplications)).toHaveLength(1);
  });

  it('approving an applicant who is already a PROMOTER marks it APPROVED with no role change and one audit row', async () => {
    const { ops } = installFakeDb(db as never, [
      [{ role: 'ADMIN' }],
      [{ userId: APPLICANT }],
      [{ id: APPLICANT, role: 'PROMOTER' }],
      [applicationRow()],
      [{ role: 'ADMIN' }],
      [{ id: APPLICANT, role: 'PROMOTER' }],
      [{ id: APP_ID }],
      [],
      [viewRow({ status: 'APPROVED' })],
      [],
    ]);

    await reviewPromoterApplication(APP_ID, ADMIN, { status: 'APPROVED' });

    expect(updatesOf(ops, users)).toHaveLength(0);
    const audits = insertsInto(ops, adminAuditLog).map((op) => stepArg(op, 'values'));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'promoter_application_approved' });
    expect(updatesOf(ops, promoterApplications)).toHaveLength(1);
  });

  it('409s for an ADMIN applicant and writes nothing', async () => {
    const { ops } = installFakeDb(db as never, [
      [{ role: 'ADMIN' }],
      [{ userId: APPLICANT }],
      [{ id: APPLICANT, role: 'ADMIN' }],
      [applicationRow()],
    ]);

    const err = await reviewPromoterApplication(APP_ID, ADMIN, { status: 'APPROVED' }).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ConflictError);
    expect(ops.filter((op) => op.root === 'update' || op.root === 'insert')).toHaveLength(0);
  });

  it('still 403s when the reviewer is no longer an admin in the database', async () => {
    installFakeDb(db as never, [
      [{ role: 'ADMIN' }],
      [{ userId: APPLICANT }],
      [{ id: APPLICANT, role: 'USER' }],
      [applicationRow()],
      [{ role: 'USER' }],
    ]);
    await expect(
      reviewPromoterApplication(APP_ID, ADMIN, { status: 'APPROVED' }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  it('rejects: no role change, no setUserRole, and the rejection audit row carries the notes', async () => {
    const { ops } = installFakeDb(db as never, rejectQueue());

    await reviewPromoterApplication(APP_ID, ADMIN, {
      status: 'REJECTED',
      reviewNotes: 'Add a website',
    });

    expect(updatesOf(ops, users)).toHaveLength(0);
    const audits = insertsInto(ops, adminAuditLog).map((op) => stepArg(op, 'values'));
    expect(audits).toEqual([
      {
        adminId: ADMIN,
        action: 'promoter_application_rejected',
        targetType: 'promoter_application',
        targetId: APP_ID,
        details: {
          userId: APPLICANT,
          organizationName: 'Warehouse Nights',
          reviewNotes: 'Add a website',
        },
      },
    ]);
    const set = stepArg(updatesOf(ops, promoterApplications)[0]!, 'set') as Record<string, unknown>;
    expect(set).toMatchObject({
      status: 'REJECTED',
      reviewedBy: ADMIN,
      reviewNotes: 'Add a website',
    });
  });

  it('stores null review notes when none are given', async () => {
    const { ops } = installFakeDb(db as never, rejectQueue());
    await reviewPromoterApplication(APP_ID, ADMIN, { status: 'REJECTED' });
    const set = stepArg(updatesOf(ops, promoterApplications)[0]!, 'set') as Record<string, unknown>;
    expect(set.reviewNotes).toBeNull();
  });

  it('returns the admin view with the applicant, submission counts and reviewer', async () => {
    installFakeDb(db as never, [
      ...rejectQueue().slice(0, 6),
      [
        {
          ...viewRow({ status: 'REJECTED', reviewedBy: ADMIN, reviewedAt: new Date() }),
          reviewerId: ADMIN,
          reviewerName: 'Boss',
        },
      ],
      [
        { submitterId: APPLICANT, status: 'APPROVED', total: 2 },
        { submitterId: APPLICANT, status: 'MERGED', total: 1 },
        { submitterId: APPLICANT, status: 'REJECTED', total: 4 },
      ],
    ]);

    const view = await reviewPromoterApplication(APP_ID, ADMIN, { status: 'REJECTED' });

    expect(view.applicant).toMatchObject({
      id: APPLICANT,
      email: 'alex@example.com',
      role: 'USER',
      submissions: { approved: 3, rejected: 4 },
    });
    expect(view.reviewedBy).toEqual({ id: ADMIN, displayName: 'Boss' });
  });

  it('maps a deadlock (40P01, as drizzle wraps it) to a retryable 409', async () => {
    const pgErr = Object.assign(new Error('deadlock detected'), { code: '40P01' });
    vi.mocked(db.transaction).mockRejectedValueOnce(new DrizzleQueryError('select', [], pgErr));

    const err = await reviewPromoterApplication(APP_ID, ADMIN, { status: 'APPROVED' }).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).message).toMatch(/retry/);
  });

  it('does not swallow other database errors', async () => {
    const boom = new Error('connection lost');
    vi.mocked(db.transaction).mockRejectedValueOnce(boom);
    await expect(reviewPromoterApplication(APP_ID, ADMIN, { status: 'REJECTED' })).rejects.toBe(
      boom,
    );
  });
});

describe('listPromoterApplications', () => {
  it('defaults to PENDING, oldest first, and returns a cursor when there is another page', async () => {
    const rows = [
      viewRow({ id: 'a', createdAt: new Date('2026-11-01T00:00:00Z') }),
      viewRow({ id: 'b', createdAt: new Date('2026-11-02T00:00:00Z') }),
      viewRow({ id: 'c', createdAt: new Date('2026-11-03T00:00:00Z') }),
    ];
    const { ops } = installFakeDb(db as never, [rows, []]);

    const result = await listPromoterApplications({ limit: 2 });

    expect(result.data.map((r) => r.id)).toEqual(['a', 'b']);
    expect(decodeCursor(result.cursor!)).toEqual({
      createdAt: '2026-11-02T00:00:00.000Z',
      id: 'b',
    });
    expect(ops[0]!.steps.some((s) => s.name === 'orderBy')).toBe(true);
  });

  it('returns a null cursor on the last page and an empty list without a counts query', async () => {
    const { ops } = installFakeDb(db as never, [[]]);
    expect(await listPromoterApplications({})).toEqual({ data: [], cursor: null });
    expect(ops).toHaveLength(1);
  });
});
