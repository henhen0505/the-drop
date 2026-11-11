import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DrizzleQueryError } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';

vi.mock('../../../../src/db/client', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn(), transaction: vi.fn() },
}));
vi.mock('../../../../src/config', () => ({
  config: { submissions: { promoterAutoPublishAfter: 3 } },
}));

import { db } from '../../../../src/db/client';
import { promoterApplications } from '../../../../src/db/schema/promoter-applications';
import {
  createPromoterApplication,
  getPromoterStatus,
} from '../../../../src/modules/promoters/promoter-application.service';
import { ConflictError, UnauthorizedError } from '../../../../src/utils/errors';
import { insertsInto, installFakeDb, stepArg, tableOf, whereOf } from '../../../helpers/fake-db';

const dialect = new PgDialect();
const USER = 'user-1';
const DAY = 864e5;
const NOW = new Date('2026-11-09T12:00:00.000Z');
const INPUT = { organizationName: 'Warehouse Nights', websiteUrl: 'https://w.example' };

function applicationRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'app-1',
    userId: USER,
    organizationName: 'Warehouse Nights',
    websiteUrl: 'https://w.example',
    socialUrl: null,
    message: null,
    status: 'PENDING',
    reviewedBy: 'admin-9',
    reviewedAt: null,
    reviewNotes: null,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-01T00:00:00Z'),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createPromoterApplication', () => {
  // Queue: user role, cooldown check, pending pre-check, insert returning.
  const happy = () => [[{ role: 'USER' }], [], [], [applicationRow()]];

  it('inserts a PENDING application for the token user and returns the applicant view', async () => {
    const { ops } = installFakeDb(db as never, happy());

    const view = await createPromoterApplication(USER, INPUT);

    const insert = insertsInto(ops, promoterApplications);
    expect(insert).toHaveLength(1);
    expect(stepArg(insert[0]!, 'values')).toEqual({
      userId: USER,
      organizationName: 'Warehouse Nights',
      websiteUrl: 'https://w.example',
      socialUrl: null,
      message: null,
    });
    expect(view).toMatchObject({ id: 'app-1', status: 'PENDING', reviewNotes: null });
    // The applicant view carries no reviewer identity.
    expect(view).not.toHaveProperty('reviewedBy');
    expect(view).not.toHaveProperty('userId');
  });

  it('takes no row lock anywhere', async () => {
    const { ops } = installFakeDb(db as never, happy());
    await createPromoterApplication(USER, INPUT);
    for (const op of ops) expect(op.steps.some((s) => s.name === 'for')).toBe(false);
  });

  it('409s when the DB role is already PROMOTER or ADMIN (stale token), before any insert', async () => {
    for (const role of ['PROMOTER', 'ADMIN']) {
      const { ops } = installFakeDb(db as never, [[{ role }]]);
      await expect(createPromoterApplication(USER, INPUT)).rejects.toBeInstanceOf(ConflictError);
      expect(insertsInto(ops, promoterApplications)).toHaveLength(0);
    }
  });

  it('401s when the user row is gone', async () => {
    installFakeDb(db as never, [[]]);
    await expect(createPromoterApplication(USER, INPUT)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('409s with applicationId when a PENDING application already exists (pre-check)', async () => {
    const { ops } = installFakeDb(db as never, [[{ role: 'USER' }], [], [{ id: 'app-7' }]]);

    const err = await createPromoterApplication(USER, INPUT).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ applicationId: 'app-7' });
    expect(insertsInto(ops, promoterApplications)).toHaveLength(0);
  });

  it('maps a unique violation from the insert (race backstop, wrapped by drizzle) to 409 with the winner id', async () => {
    const pgErr = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'uq_promoter_applications_pending',
    });
    // The transaction fails; the only query after it is the lookup of the winning application.
    installFakeDb(db as never, [[{ id: 'app-winner' }]]);
    vi.mocked(db.transaction).mockRejectedValueOnce(new DrizzleQueryError('insert', [], pgErr));

    const err = await createPromoterApplication(USER, INPUT).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ applicationId: 'app-winner' });
  });

  it('rethrows a unique violation on any other constraint', async () => {
    const pgErr = Object.assign(new Error('duplicate key'), {
      code: '23505',
      constraint: 'promoter_applications_pkey',
    });
    const wrapped = new DrizzleQueryError('insert', [], pgErr);
    vi.mocked(db.transaction).mockRejectedValueOnce(wrapped);
    await expect(createPromoterApplication(USER, INPUT)).rejects.toBe(wrapped);
  });

  it('does not map other database errors', async () => {
    const boom = new Error('connection lost');
    vi.mocked(db.transaction).mockRejectedValueOnce(boom);
    await expect(createPromoterApplication(USER, INPUT)).rejects.toBe(boom);
  });

  describe('30-day cooldown', () => {
    it('binds a JS-computed cutoff (now - 30 days) and compares with a strict >', async () => {
      const { ops } = installFakeDb(db as never, happy());

      await createPromoterApplication(USER, INPUT);

      const where = whereOf(ops[1], dialect);
      expect(tableOf(ops[1]!)).toBe(promoterApplications);
      expect(where.sql).toContain('"reviewed_at" >');
      expect(where.sql).not.toMatch(/interval/i);
      expect(where.params).toContain(new Date(NOW.getTime() - 30 * DAY).toISOString());
    });

    it('follows the clock: the bound cutoff moves with fake time', async () => {
      const { ops } = installFakeDb(db as never, happy());
      vi.setSystemTime(new Date(NOW.getTime() + 5 * DAY));

      await createPromoterApplication(USER, INPUT);

      expect(whereOf(ops[1], dialect).params).toContain(
        new Date(NOW.getTime() + 5 * DAY - 30 * DAY).toISOString(),
      );
    });

    it('409s with reapplyAfter = reviewedAt + 30 days when a recent rejection is found', async () => {
      const reviewedAt = new Date(NOW.getTime() - 10 * DAY);
      const { ops } = installFakeDb(db as never, [[{ role: 'USER' }], [{ reviewedAt }]]);

      const err = await createPromoterApplication(USER, INPUT).catch((e: unknown) => e);

      expect(err).toBeInstanceOf(ConflictError);
      expect((err as ConflictError).details).toEqual({
        reapplyAfter: new Date(reviewedAt.getTime() + 30 * DAY).toISOString(),
      });
      expect(insertsInto(ops, promoterApplications)).toHaveLength(0);
    });
  });
});

describe('getPromoterStatus', () => {
  const userRow = (role: string) => ({ role, roleChangedAt: null });

  it('lets a USER with no application apply', async () => {
    installFakeDb(db as never, [[userRow('USER')], []]);
    await expect(getPromoterStatus(USER)).resolves.toEqual({
      role: 'USER',
      application: null,
      vetting: null,
      canApply: true,
      reapplyAfter: null,
    });
  });

  it('401s when the user row is gone', async () => {
    installFakeDb(db as never, [[]]);
    await expect(getPromoterStatus(USER)).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('cannot apply while an application is PENDING', async () => {
    installFakeDb(db as never, [[userRow('USER')], [applicationRow()]]);
    const status = await getPromoterStatus(USER);
    expect(status.canApply).toBe(false);
    expect(status.reapplyAfter).toBeNull();
    expect(status.application).toMatchObject({ id: 'app-1', status: 'PENDING' });
  });

  it('is inside the cooldown 1 ms before 30 days, and open at exactly 30 days', async () => {
    const edge = new Date(NOW.getTime() - 30 * DAY);
    const rejected = (reviewedAt: Date) =>
      applicationRow({ status: 'REJECTED', reviewedAt, reviewNotes: 'Add a website' });

    installFakeDb(db as never, [[userRow('USER')], [rejected(new Date(edge.getTime() + 1))]]);
    const inside = await getPromoterStatus(USER);
    expect(inside.canApply).toBe(false);
    expect(inside.reapplyAfter).toEqual(new Date(NOW.getTime() + 1));

    installFakeDb(db as never, [[userRow('USER')], [rejected(edge)]]);
    const open = await getPromoterStatus(USER);
    expect(open.canApply).toBe(true);
    expect(open.reapplyAfter).toBeNull();
  });

  it('shows the applicant the review notes on their own rejected application', async () => {
    const reviewedAt = new Date(NOW.getTime() - DAY);
    installFakeDb(db as never, [
      [userRow('USER')],
      [applicationRow({ status: 'REJECTED', reviewedAt, reviewNotes: 'Add a website' })],
    ]);
    const status = await getPromoterStatus(USER);
    expect(status.application?.reviewNotes).toBe('Add a website');
    expect(status.application).not.toHaveProperty('reviewedBy');
  });

  it('includes vetting only for a PROMOTER, and cannot apply', async () => {
    installFakeDb(db as never, [
      [{ role: 'PROMOTER', roleChangedAt: new Date('2026-10-01T00:00:00Z') }],
      [applicationRow({ status: 'APPROVED', reviewedAt: new Date('2026-10-01T00:00:00Z') })],
      [{ reviewed: 1 }],
    ]);
    const status = await getPromoterStatus(USER);
    expect(status.vetting).toEqual({ threshold: 3, approvedSincePromotion: 1, vetted: false });
    expect(status.canApply).toBe(false);
  });
});
