import { and, count, desc, eq, ilike, or, sql, type SQL } from 'drizzle-orm';
import {
  USER_ROLES,
  type PromoterVetting,
  type ReportStatus,
  type SubmissionStatus,
  type UserRole,
} from '@the-drop/types';
import { config } from '../../config/index';
import { db } from '../../db/client';
import { adminAuditLog } from '../../db/schema/admin';
import { promoterApplications } from '../../db/schema/promoter-applications';
import { eventReports } from '../../db/schema/reports';
import { communitySubmissions } from '../../db/schema/submissions';
import { users } from '../../db/schema/users';
import { ConflictError, NotFoundError, NotImplementedError } from '../../utils/errors';
import { logger } from '../../utils/logger';
import { decodeTimestampIdCursor, encodeCursor, parseLimit } from '../../utils/pagination';
import { isDeadlockDetected } from '../../utils/pg-error';
import {
  toPromoterApplicationView,
  type PromoterApplicationView,
} from '../promoters/promoter-application.service';
import { createEnrolment } from '../auth/device-enrolment.service';
import { signInLinkFor } from '../auth/sign-in-code';
import { getPromoterVetting, setUserRole } from '../users/role.service';
import type { ListAdminUsersQuery, SetUserRoleBody } from './admin-user.validation';

export interface AdminUserListItem {
  id: string;
  email: string;
  displayName: string;
  avatarUrl: string | null;
  role: UserRole;
  emailVerified: boolean;
  createdAt: Date;
  roleChangedAt: Date | null;
}

export interface AdminUserRoleChange {
  from: UserRole;
  to: UserRole;
  changedBy: { id: string; displayName: string } | null;
  reason: string | null;
  applicationId: string | null;
  changedAt: Date;
}

export interface AdminUserDetail extends AdminUserListItem {
  authMethods: { password: boolean; google: boolean };
  submissions: { pending: number; approved: number; rejected: number; merged: number };
  // Reports this user filed: how often an admin acted on them (resolved) or didn't (dismissed).
  reports: { open: number; resolved: number; dismissed: number };
  promoterVetting: PromoterVetting | null;
  roleHistory: AdminUserRoleChange[];
  latestPromoterApplication: PromoterApplicationView | null;
}

export interface ListAdminUsersResult {
  data: AdminUserListItem[];
  cursor: string | null;
}

const ROLE_HISTORY_LIMIT = 20;

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export async function listAdminUsers(opts: ListAdminUsersQuery): Promise<ListAdminUsersResult> {
  const limit = parseLimit(opts.limit);
  const cursorData = opts.cursor ? decodeTimestampIdCursor(opts.cursor, 'createdAt') : undefined;

  const conditions: SQL[] = [];
  if (opts.q) {
    const pattern = `%${escapeLike(opts.q)}%`;
    conditions.push(or(ilike(users.email, pattern), ilike(users.displayName, pattern))!);
  }
  if (opts.role) {
    conditions.push(eq(users.role, opts.role));
  }
  if (cursorData) {
    conditions.push(
      sql`(${users.createdAt}, ${users.id}) < (${cursorData.at}::timestamptz, ${cursorData.id}::uuid)`,
    );
  }

  // Explicit projection: password_hash and google_id are never read for the list.
  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      avatarUrl: users.avatarUrl,
      role: users.role,
      emailVerified: users.emailVerified,
      createdAt: users.createdAt,
      roleChangedAt: users.roleChangedAt,
    })
    .from(users)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(users.createdAt), desc(users.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const data = hasMore ? rows.slice(0, limit) : rows;
  const last = data[data.length - 1];
  const cursor =
    hasMore && last ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id }) : null;

  return { data, cursor };
}

function isUserRole(value: unknown): value is UserRole {
  return typeof value === 'string' && (USER_ROLES as readonly string[]).includes(value);
}

/** Reads one change_role audit row's details; returns null for a row that is not shaped as written. */
function parseRoleChangeDetails(
  details: unknown,
): { from: UserRole; to: UserRole; reason: string | null; applicationId: string | null } | null {
  if (typeof details !== 'object' || details === null) return null;
  const { from, to, reason, applicationId } = details as Record<string, unknown>;
  if (!isUserRole(from) || !isUserRole(to)) return null;
  return {
    from,
    to,
    reason: typeof reason === 'string' ? reason : null,
    applicationId: typeof applicationId === 'string' ? applicationId : null,
  };
}

export async function getAdminUser(userId: string): Promise<AdminUserDetail> {
  const [row] = await db
    .select({
      id: users.id,
      email: users.email,
      displayName: users.displayName,
      avatarUrl: users.avatarUrl,
      role: users.role,
      emailVerified: users.emailVerified,
      createdAt: users.createdAt,
      roleChangedAt: users.roleChangedAt,
      passwordHash: users.passwordHash,
      googleId: users.googleId,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) throw new NotFoundError('User not found');

  // Only booleans leave this function; the hash and the Google subject id never do.
  const { passwordHash, googleId, ...item } = row;
  const authMethods = { password: passwordHash !== null, google: googleId !== null };

  const statusCounts = await db
    .select({ status: communitySubmissions.status, total: count() })
    .from(communitySubmissions)
    .where(eq(communitySubmissions.submitterId, userId))
    .groupBy(communitySubmissions.status);
  const byStatus = new Map<SubmissionStatus, number>(
    statusCounts.map((entry) => [entry.status, entry.total]),
  );
  const submissions = {
    pending: byStatus.get('PENDING') ?? 0,
    approved: byStatus.get('APPROVED') ?? 0,
    rejected: byStatus.get('REJECTED') ?? 0,
    merged: byStatus.get('MERGED') ?? 0,
  };

  const promoterVetting =
    item.role === 'PROMOTER'
      ? await getPromoterVetting(db, { userId, roleChangedAt: item.roleChangedAt })
      : null;

  const historyRows = await db
    .select({
      id: adminAuditLog.id,
      details: adminAuditLog.details,
      changedAt: adminAuditLog.createdAt,
      adminId: adminAuditLog.adminId,
      adminName: users.displayName,
    })
    .from(adminAuditLog)
    .leftJoin(users, eq(users.id, adminAuditLog.adminId))
    .where(
      and(
        eq(adminAuditLog.action, 'change_role'),
        eq(adminAuditLog.targetType, 'user'),
        eq(adminAuditLog.targetId, userId),
      ),
    )
    .orderBy(desc(adminAuditLog.createdAt), desc(adminAuditLog.id))
    .limit(ROLE_HISTORY_LIMIT);

  const roleHistory: AdminUserRoleChange[] = [];
  for (const entry of historyRows) {
    const parsed = parseRoleChangeDetails(entry.details);
    if (!parsed) {
      logger.warn(
        { userId, auditId: entry.id },
        'Skipping a change_role audit row with unreadable details',
      );
      continue;
    }
    roleHistory.push({
      ...parsed,
      changedBy:
        entry.adminName === null ? null : { id: entry.adminId, displayName: entry.adminName },
      changedAt: entry.changedAt,
    });
  }

  const [latestApplication] = await db
    .select()
    .from(promoterApplications)
    .where(eq(promoterApplications.userId, userId))
    .orderBy(desc(promoterApplications.createdAt), desc(promoterApplications.id))
    .limit(1);

  const reportCounts = await db
    .select({ status: eventReports.status, total: count() })
    .from(eventReports)
    .where(eq(eventReports.reporterId, userId))
    .groupBy(eventReports.status);
  const reportsByStatus = new Map<ReportStatus, number>(
    reportCounts.map((entry) => [entry.status, entry.total]),
  );
  const reports = {
    open: reportsByStatus.get('OPEN') ?? 0,
    resolved: reportsByStatus.get('RESOLVED') ?? 0,
    dismissed: reportsByStatus.get('DISMISSED') ?? 0,
  };

  return {
    ...item,
    authMethods,
    submissions,
    reports,
    promoterVetting,
    roleHistory,
    latestPromoterApplication: latestApplication
      ? toPromoterApplicationView(latestApplication)
      : null,
  };
}

/**
 * PUT /admin/users/:id/role. One transaction holds the role change and its audit row; the
 * response is read after commit. A 40P01 is caught outside the transaction (it has already
 * rolled back) and reported as a retryable 409.
 */
export async function updateUserRole(
  actorId: string,
  targetId: string,
  input: SetUserRoleBody,
): Promise<AdminUserDetail> {
  try {
    await db.transaction((tx) =>
      setUserRole(tx, actorId, targetId, input.role, { reason: input.reason }),
    );
  } catch (err) {
    if (isDeadlockDetected(err)) {
      throw new ConflictError('Another admin changed this user at the same time; retry');
    }
    throw err;
  }
  return getAdminUser(targetId);
}

/**
 * POST /admin/users/:id/device-enrolment: a 24 h sign-in link for a non-admin password account. The
 * actor is the verified token's subject (the controller passes it). Refuses an ADMIN-role target,
 * the actor included, and answers 501 without FRONTEND_URL (only a non-production host can lack it)
 * before anything is read or spent.
 */
export async function createSignInLink(
  actorId: string,
  targetId: string,
): Promise<{ link: string; accountEmail: string; expiresAt: Date }> {
  const frontendUrl = config.frontendUrl;
  if (!frontendUrl) throw new NotImplementedError('Sign-in links need FRONTEND_URL');
  const { code, expiresAt, accountEmail } = await createEnrolment({
    issuedBy: 'admin',
    userId: targetId,
    adminId: actorId,
  });
  return { link: signInLinkFor(frontendUrl, code), accountEmail, expiresAt };
}
