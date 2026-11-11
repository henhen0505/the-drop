import { and, desc, eq, gt } from 'drizzle-orm';
import type { PromoterApplicationStatus, PromoterVetting, UserRole } from '@the-drop/types';
import { db } from '../../db/client';
import { promoterApplications } from '../../db/schema/promoter-applications';
import { users } from '../../db/schema/users';
import { ConflictError, UnauthorizedError } from '../../utils/errors';
import { isUniqueViolation, pgErrorConstraint } from '../../utils/pg-error';
import { getPromoterVetting } from '../users/role.service';
import type { CreatePromoterApplicationBody } from './promoter-application.validation';

const PENDING_INDEX = 'uq_promoter_applications_pending';
export const REAPPLY_COOLDOWN_DAYS = 30;
const DAY_MS = 864e5;

export type PromoterApplicationRow = typeof promoterApplications.$inferSelect;

/** What an applicant sees of their own application (no reviewer identity). */
export interface PromoterApplicationView {
  id: string;
  organizationName: string;
  websiteUrl: string | null;
  socialUrl: string | null;
  message: string | null;
  status: PromoterApplicationStatus;
  reviewNotes: string | null;
  reviewedAt: Date | null;
  createdAt: Date;
}

export interface PromoterStatus {
  role: UserRole;
  application: PromoterApplicationView | null;
  vetting: PromoterVetting | null;
  canApply: boolean;
  reapplyAfter: Date | null;
}

export function toPromoterApplicationView(row: PromoterApplicationRow): PromoterApplicationView {
  return {
    id: row.id,
    organizationName: row.organizationName,
    websiteUrl: row.websiteUrl,
    socialUrl: row.socialUrl,
    message: row.message,
    status: row.status,
    // Written by the admin for the applicant, and shown to them.
    reviewNotes: row.reviewNotes,
    reviewedAt: row.reviewedAt,
    createdAt: row.createdAt,
  };
}

/** Rejections reviewed after this instant still block a new application. Bound as a parameter. */
function cooldownCutoff(): Date {
  return new Date(Date.now() - REAPPLY_COOLDOWN_DAYS * DAY_MS);
}

function reapplyAfter(reviewedAt: Date): Date {
  return new Date(reviewedAt.getTime() + REAPPLY_COOLDOWN_DAYS * DAY_MS);
}

export async function getPromoterStatus(userId: string): Promise<PromoterStatus> {
  const [user] = await db
    .select({ role: users.role, roleChangedAt: users.roleChangedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) throw new UnauthorizedError('Account no longer exists');

  const [latest] = await db
    .select()
    .from(promoterApplications)
    .where(eq(promoterApplications.userId, userId))
    .orderBy(desc(promoterApplications.createdAt), desc(promoterApplications.id))
    .limit(1);

  // A rejection inside the cooldown is always the latest application: nothing can be filed meanwhile.
  const cooldownEnds =
    latest?.status === 'REJECTED' && latest.reviewedAt && latest.reviewedAt > cooldownCutoff()
      ? reapplyAfter(latest.reviewedAt)
      : null;

  const vetting =
    user.role === 'PROMOTER'
      ? await getPromoterVetting(db, { userId, roleChangedAt: user.roleChangedAt })
      : null;

  return {
    role: user.role,
    application: latest ? toPromoterApplicationView(latest) : null,
    vetting,
    canApply: user.role === 'USER' && latest?.status !== 'PENDING' && cooldownEnds === null,
    reapplyAfter: cooldownEnds,
  };
}

async function findPendingId(userId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ id: promoterApplications.id })
    .from(promoterApplications)
    .where(and(eq(promoterApplications.userId, userId), eq(promoterApplications.status, 'PENDING')))
    .limit(1);
  return row?.id;
}

/**
 * Files an application. The role read takes no row lock. The insert's FK check takes FOR KEY SHARE
 * on the users row, so it waits behind a role change or review in flight but holds nothing they
 * could need: the lock order (users row, then application row) is never inverted.
 * A PENDING application created at the same moment as a direct grant is harmless: approving it
 * becomes a no-op grant.
 */
export async function createPromoterApplication(
  userId: string,
  input: CreatePromoterApplicationBody,
): Promise<PromoterApplicationView> {
  try {
    const row = await db.transaction(async (tx) => {
      const [user] = await tx
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      if (!user) throw new UnauthorizedError('Account no longer exists');
      if (user.role !== 'USER') {
        throw new ConflictError('Only regular users can apply to become a promoter');
      }

      const [rejected] = await tx
        .select({ reviewedAt: promoterApplications.reviewedAt })
        .from(promoterApplications)
        .where(
          and(
            eq(promoterApplications.userId, userId),
            eq(promoterApplications.status, 'REJECTED'),
            gt(promoterApplications.reviewedAt, cooldownCutoff()),
          ),
        )
        .orderBy(desc(promoterApplications.reviewedAt))
        .limit(1);
      if (rejected?.reviewedAt) {
        throw new ConflictError('Your last application was rejected recently', {
          reapplyAfter: reapplyAfter(rejected.reviewedAt).toISOString(),
        });
      }

      const [pending] = await tx
        .select({ id: promoterApplications.id })
        .from(promoterApplications)
        .where(
          and(eq(promoterApplications.userId, userId), eq(promoterApplications.status, 'PENDING')),
        )
        .limit(1);
      if (pending) {
        throw new ConflictError('You already have a pending application', {
          applicationId: pending.id,
        });
      }

      const [created] = await tx
        .insert(promoterApplications)
        .values({
          userId,
          organizationName: input.organizationName,
          websiteUrl: input.websiteUrl ?? null,
          socialUrl: input.socialUrl ?? null,
          message: input.message ?? null,
        })
        .returning();
      if (!created) throw new Error('Failed to create promoter application');
      return created;
    });
    return toPromoterApplicationView(row);
  } catch (err) {
    // Two concurrent requests both passed the pre-check; the unique index let one through.
    // The aborted transaction can't be read from, so look the winner up afterwards.
    if (isUniqueViolation(err) && pgErrorConstraint(err) === PENDING_INDEX) {
      const applicationId = await findPendingId(userId);
      throw new ConflictError(
        'You already have a pending application',
        applicationId ? { applicationId } : undefined,
      );
    }
    throw err;
  }
}
