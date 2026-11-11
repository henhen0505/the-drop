import { and, asc, count, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { UserRole } from '@the-drop/types';
import { db } from '../../db/client';
import { promoterApplications } from '../../db/schema/promoter-applications';
import { communitySubmissions } from '../../db/schema/submissions';
import { users } from '../../db/schema/users';
import { ConflictError, ForbiddenError, NotFoundError } from '../../utils/errors';
import { decodeTimestampIdCursor, encodeCursor, parseLimit } from '../../utils/pagination';
import { isDeadlockDetected } from '../../utils/pg-error';
import {
  toPromoterApplicationView,
  type PromoterApplicationView,
} from '../promoters/promoter-application.service';
import { setUserRole } from '../users/role.service';
import { logAdminAction } from './audit';
import type { ReviewPromoterApplicationBody } from './promoter-application-review.validation';

export interface AdminPromoterApplicationView extends PromoterApplicationView {
  applicant: {
    id: string;
    email: string;
    displayName: string;
    role: UserRole;
    createdAt: Date;
    submissions: { approved: number; rejected: number };
  };
  reviewedBy: { id: string; displayName: string } | null;
}

export interface ListPromoterApplicationsOptions {
  status?: 'PENDING' | 'APPROVED' | 'REJECTED';
  cursor?: string;
  limit?: number;
}

export interface ListPromoterApplicationsResult {
  data: AdminPromoterApplicationView[];
  cursor: string | null;
}

const reviewer = alias(users, 'reviewer');

/** Oldest first, like the submission queue. Approved and merged submissions both count as approved. */
async function selectViews(
  where: SQL | undefined,
  limit?: number,
): Promise<AdminPromoterApplicationView[]> {
  const query = db
    .select({
      application: promoterApplications,
      applicantId: users.id,
      applicantEmail: users.email,
      applicantName: users.displayName,
      applicantRole: users.role,
      applicantCreatedAt: users.createdAt,
      reviewerId: reviewer.id,
      reviewerName: reviewer.displayName,
    })
    .from(promoterApplications)
    .innerJoin(users, eq(users.id, promoterApplications.userId))
    .leftJoin(reviewer, eq(reviewer.id, promoterApplications.reviewedBy))
    .where(where)
    .orderBy(asc(promoterApplications.createdAt), asc(promoterApplications.id));
  const rows = await (limit === undefined ? query : query.limit(limit));
  if (rows.length === 0) return [];

  const counts = await db
    .select({
      submitterId: communitySubmissions.submitterId,
      status: communitySubmissions.status,
      total: count(),
    })
    .from(communitySubmissions)
    .where(
      and(
        inArray(communitySubmissions.submitterId, [...new Set(rows.map((r) => r.applicantId))]),
        inArray(communitySubmissions.status, ['APPROVED', 'MERGED', 'REJECTED']),
      ),
    )
    .groupBy(communitySubmissions.submitterId, communitySubmissions.status);

  const tally = new Map<string, { approved: number; rejected: number }>();
  for (const entry of counts) {
    const current = tally.get(entry.submitterId) ?? { approved: 0, rejected: 0 };
    if (entry.status === 'REJECTED') current.rejected += entry.total;
    else current.approved += entry.total;
    tally.set(entry.submitterId, current);
  }

  return rows.map((row) => ({
    ...toPromoterApplicationView(row.application),
    applicant: {
      id: row.applicantId,
      email: row.applicantEmail,
      displayName: row.applicantName,
      role: row.applicantRole,
      createdAt: row.applicantCreatedAt,
      submissions: tally.get(row.applicantId) ?? { approved: 0, rejected: 0 },
    },
    reviewedBy:
      row.reviewerId === null || row.reviewerName === null
        ? null
        : { id: row.reviewerId, displayName: row.reviewerName },
  }));
}

export async function listPromoterApplications(
  opts: ListPromoterApplicationsOptions,
): Promise<ListPromoterApplicationsResult> {
  const limit = parseLimit(opts.limit);
  const cursorData = opts.cursor ? decodeTimestampIdCursor(opts.cursor, 'createdAt') : undefined;

  const conditions: SQL[] = [eq(promoterApplications.status, opts.status ?? 'PENDING')];
  if (cursorData) {
    conditions.push(
      sql`(${promoterApplications.createdAt}, ${promoterApplications.id}) > (${cursorData.at}::timestamptz, ${cursorData.id}::uuid)`,
    );
  }

  const rows = await selectViews(and(...conditions), limit + 1);
  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const last = data[data.length - 1];
  const cursor =
    hasMore && last ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id }) : null;
  return { data, cursor };
}

/**
 * Approve or reject a pending application. One transaction, one lock order everywhere: the users
 * row first, then the application row. The first read is unlocked and only finds the applicant;
 * the status is checked again once both rows are locked. A 40P01 is caught outside the
 * transaction (it has already rolled back) and reported as a retryable 409.
 */
export async function reviewPromoterApplication(
  applicationId: string,
  adminId: string,
  input: ReviewPromoterApplicationBody,
): Promise<AdminPromoterApplicationView> {
  try {
    await db.transaction(async (tx) => {
      // Plain read, no lock: it does not change the users-then-application lock order.
      const [actor] = await tx
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, adminId))
        .limit(1);
      if (actor?.role !== 'ADMIN') throw new ForbiddenError('Required role: ADMIN');

      const [probe] = await tx
        .select({ userId: promoterApplications.userId })
        .from(promoterApplications)
        .where(eq(promoterApplications.id, applicationId))
        .limit(1);
      if (!probe) throw new NotFoundError('Promoter application not found');

      const [applicant] = await tx
        .select({ id: users.id, role: users.role })
        .from(users)
        .where(eq(users.id, probe.userId))
        .limit(1)
        .for('update');
      if (!applicant) throw new NotFoundError('Promoter application not found');

      const [application] = await tx
        .select()
        .from(promoterApplications)
        .where(eq(promoterApplications.id, applicationId))
        .limit(1)
        .for('update');
      if (!application) throw new NotFoundError('Promoter application not found');
      if (application.userId !== applicant.id) {
        throw new ConflictError('Application does not belong to the applicant');
      }
      if (application.status !== 'PENDING') {
        throw new ConflictError('Application has already been reviewed');
      }

      // A blank note is no note.
      const reviewNotes = input.reviewNotes?.trim() ? input.reviewNotes : null;

      if (input.status === 'APPROVED') {
        if (applicant.role === 'ADMIN') {
          throw new ConflictError('The applicant is an admin; there is nothing to approve');
        }
        // Already a promoter: changed is false and the application is simply marked APPROVED.
        await setUserRole(tx, adminId, applicant.id, 'PROMOTER', { applicationId });
      }

      const [updated] = await tx
        .update(promoterApplications)
        .set({
          status: input.status,
          reviewedBy: adminId,
          reviewedAt: sql`now()`,
          reviewNotes,
        })
        .where(eq(promoterApplications.id, applicationId))
        .returning({ id: promoterApplications.id });
      if (!updated) throw new Error('Failed to update promoter application');

      await logAdminAction(tx, {
        adminId,
        action: `promoter_application_${input.status.toLowerCase()}`,
        targetType: 'promoter_application',
        targetId: applicationId,
        details: {
          userId: applicant.id,
          organizationName: application.organizationName,
          reviewNotes,
        },
      });
    });
  } catch (err) {
    if (isDeadlockDetected(err)) {
      throw new ConflictError('Another admin changed this user at the same time; retry');
    }
    throw err;
  }

  const [view] = await selectViews(eq(promoterApplications.id, applicationId));
  if (!view) throw new NotFoundError('Promoter application not found');
  return view;
}
