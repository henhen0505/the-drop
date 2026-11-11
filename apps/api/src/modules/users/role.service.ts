import { and, count, eq, gte, inArray, isNotNull, sql, type SQL } from 'drizzle-orm';
import type { PromoterVetting } from '@the-drop/types';
import { config } from '../../config';
import { promoterApplications } from '../../db/schema/promoter-applications';
import { communitySubmissions } from '../../db/schema/submissions';
import { users } from '../../db/schema/users';
import type { DbTx } from '../../dedup/types';
import { logAdminAction } from '../admin/audit';
import { ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors';

/**
 * The only roles the API can assign. ADMIN is granted by SQL only
 * (architecture/design-roles-catalog-moderation.md, D3).
 */
export type AssignableRole = 'USER' | 'PROMOTER';

/** Review note stored on a pending application that a direct grant closed. */
export const DIRECT_GRANT_NOTE = 'Granted directly by an admin';

export interface SetUserRoleContext {
  reason?: string;
  applicationId?: string;
}

/**
 * The one code path that changes a user's role. Call it inside a transaction.
 *
 * Lock order for every path: the users row first, then the promoter_applications row. The actor
 * read is a plain read and takes no row lock. The audit insert's FK takes FOR KEY SHARE on the
 * actor's users row, which conflicts with FOR UPDATE on that row, so a cycle is possible only when
 * two admins act on each other at the same moment. That surfaces as a 40P01; callers that run this
 * inside db.transaction map it to a retryable 409 outside it.
 */
export async function setUserRole(
  tx: DbTx,
  actorId: string,
  targetId: string,
  role: AssignableRole,
  ctx: SetUserRoleContext,
): Promise<{ changed: boolean }> {
  // Runtime guard behind the type: no caller can make this function write ADMIN.
  if (role !== 'USER' && role !== 'PROMOTER') {
    throw new ValidationError('Only USER and PROMOTER can be assigned', { field: 'role' });
  }

  const [actor] = await tx
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, actorId))
    .limit(1);
  if (actor?.role !== 'ADMIN') {
    throw new ForbiddenError('Required role: ADMIN');
  }

  const [target] = await tx
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(eq(users.id, targetId))
    .limit(1)
    .for('update');
  if (!target) throw new NotFoundError('User not found');

  // Compare the DB's canonical id: the route param may be an upper-case spelling of the same uuid.
  if (target.id === actorId) throw new ForbiddenError('You cannot change your own role');
  if (target.role === 'ADMIN') {
    throw new ForbiddenError('Admin roles are managed outside the app');
  }

  if (target.role === role) return { changed: false };

  await tx
    .update(users)
    .set({ role, roleChangedAt: sql`now()`, updatedAt: sql`now()` })
    .where(eq(users.id, targetId));

  await logAdminAction(tx, {
    adminId: actorId,
    action: 'change_role',
    targetType: 'user',
    targetId,
    details: {
      from: target.role,
      to: role,
      reason: ctx.reason ?? null,
      applicationId: ctx.applicationId ?? null,
    },
  });

  // A direct grant closes the user's PENDING application so the queue shows no stale item. When an
  // application is being approved (ctx.applicationId) its review writes the outcome itself, with its
  // own notes, so this must not touch it.
  if (role === 'PROMOTER' && !ctx.applicationId) {
    const [pending] = await tx
      .select({
        id: promoterApplications.id,
        organizationName: promoterApplications.organizationName,
      })
      .from(promoterApplications)
      .where(
        and(eq(promoterApplications.userId, targetId), eq(promoterApplications.status, 'PENDING')),
      )
      .limit(1)
      .for('update');
    if (pending) {
      await tx
        .update(promoterApplications)
        .set({
          status: 'APPROVED',
          reviewedBy: actorId,
          reviewedAt: sql`now()`,
          reviewNotes: DIRECT_GRANT_NOTE,
        })
        .where(eq(promoterApplications.id, pending.id));
      // reviewed_by is SET NULL when the admin is deleted; the audit row keeps the actor.
      await logAdminAction(tx, {
        adminId: actorId,
        action: 'promoter_application_approved',
        targetType: 'promoter_application',
        targetId: pending.id,
        details: {
          userId: targetId,
          organizationName: pending.organizationName,
          reviewNotes: DIRECT_GRANT_NOTE,
          directGrant: true,
        },
      });
    }
  }

  return { changed: true };
}

/**
 * A promoter is vetted once enough of their submissions were approved or merged by an actual
 * admin. Only submissions created since the latest role change count; NULL keeps the
 * all-history count (promoters set by SQL). Threshold 0 means always vetted, with no query.
 */
export async function getPromoterVetting(
  tx: Pick<DbTx, 'select'>,
  opts: { userId: string; roleChangedAt: Date | null },
): Promise<PromoterVetting> {
  const threshold = config.submissions.promoterAutoPublishAfter;
  if (threshold === 0) return { threshold, approvedSincePromotion: 0, vetted: true };

  const conditions: SQL[] = [
    eq(communitySubmissions.submitterId, opts.userId),
    inArray(communitySubmissions.status, ['APPROVED', 'MERGED']),
    isNotNull(communitySubmissions.reviewedBy),
  ];
  if (opts.roleChangedAt) {
    conditions.push(gte(communitySubmissions.createdAt, opts.roleChangedAt));
  }

  const [row] = await tx
    .select({ reviewed: count() })
    .from(communitySubmissions)
    .where(and(...conditions));
  const approvedSincePromotion = row?.reviewed ?? 0;
  return { threshold, approvedSincePromotion, vetted: approvedSincePromotion >= threshold };
}
