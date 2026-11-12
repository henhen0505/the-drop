import { and, count, desc, eq, sql, type SQL } from 'drizzle-orm';
import type { SubmissionStatus } from '@the-drop/types';
import { db } from '../../db/client';
import { communitySubmissions } from '../../db/schema/submissions';
import { users } from '../../db/schema/users';
import { venues } from '../../db/schema/venues';
import { acquireDedupLock } from '../../dedup/lock';
import type { DbTx } from '../../dedup/types';
import { ConflictError, UnauthorizedError, ValidationError } from '../../utils/errors';
import { logger } from '../../utils/logger';
import { decodeTimestampIdCursor, encodeCursor, parseLimit } from '../../utils/pagination';
import { isDeadlockDetected, isForeignKeyViolation, pgErrorConstraint } from '../../utils/pg-error';
import { getPromoterVetting } from '../users/role.service';
import { convertSubmission } from './submission-conversion';
import { toSubmissionView, type SubmissionRow, type SubmissionView } from './submission-view';
import type { CreateSubmissionInput } from './submission.validation';

// Not in any spec: a cheap guard so one account can't flood the admin review queue.
export const MAX_PENDING_SUBMISSIONS_PER_USER = 10;

export const AUTO_PUBLISH_NOTE = 'Auto-published: promoter vetting period complete';

export interface CreateSubmissionResult {
  id: string;
  status: SubmissionStatus;
  createdAt: Date;
}

export interface MySubmissionsOptions {
  status?: SubmissionStatus;
  cursor?: string;
  limit?: number;
}

export interface MySubmissionsResult {
  data: SubmissionView[];
  cursor: string | null;
}

/**
 * Publishes inside a savepoint so a conversion failure rolls back only the attempt: the
 * submission stays PENDING for an admin instead of the promoter's whole request failing.
 */
async function tryAutoPublish(tx: DbTx, submission: SubmissionRow): Promise<boolean> {
  try {
    await tx.transaction(async (savepoint) => {
      await convertSubmission(savepoint, submission);
      await savepoint
        .update(communitySubmissions)
        .set({ status: 'APPROVED', reviewedAt: new Date(), reviewNotes: AUTO_PUBLISH_NOTE })
        .where(eq(communitySubmissions.id, submission.id));
    });
    return true;
  } catch (err) {
    logger.error(
      { err, submissionId: submission.id },
      'submission: auto-publish failed, left PENDING',
    );
    return false;
  }
}

const VENUE_FK = 'community_submissions_venue_id_venues_id_fk';

/**
 * Both errors have already rolled the transaction back, so this runs outside it. A venue deleted
 * between the check and the insert gets the same 400 as the check; a deadlock victim is retryable.
 */
function mapCreateError(err: unknown): unknown {
  if (isForeignKeyViolation(err) && pgErrorConstraint(err) === VENUE_FK) {
    return new ValidationError('Venue not found', { field: 'venueId' });
  }
  if (isDeadlockDetected(err)) {
    return new ConflictError('Another change was in progress; retry');
  }
  return err;
}

export async function createSubmission(
  userId: string,
  input: CreateSubmissionInput,
): Promise<CreateSubmissionResult> {
  try {
    return await insertSubmission(userId, input);
  } catch (err) {
    throw mapCreateError(err);
  }
}

async function insertSubmission(
  userId: string,
  input: CreateSubmissionInput,
): Promise<CreateSubmissionResult> {
  return db.transaction(async (tx) => {
    // First statement, on purpose. Auto-publish is decided from this DB row, never from the token.
    // FOR SHARE makes a concurrent role change (FOR UPDATE) wait for this submission to commit, so
    // "submitted while promoter" is linearizable. It comes before the insert because the insert's FK
    // check takes a weaker lock on the same row; taking the stronger one first avoids a lock upgrade
    // while a role change is queued.
    //
    // Lock order: the dedup lock comes before any row lock, including an FK's KEY SHARE. The one
    // exception is this users FOR SHARE: code that holds the dedup lock never takes a users-row lock
    // stronger than FOR KEY SHARE (FK checks from audit rows and reviewed_by columns take exactly that
    // and are fine), and the role-change path never takes the dedup lock, so no cycle closes.
    const [account] = await tx
      .select({ role: users.role, roleChangedAt: users.roleChangedAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1)
      .for('share');
    // Same as requireCurrentRole: a valid token for a deleted account is a 401, not a 500 or a PENDING row.
    if (!account) throw new UnauthorizedError('Account no longer exists');

    // Decided before the insert so the dedup lock is taken before the insert's FK KEY SHARE on the
    // venue; otherwise a dedup-lock holder that needs FOR UPDATE on that venue deadlocks with us.
    // Vetting counts only reviewed APPROVED/MERGED rows, so the new PENDING row can't change it.
    // The lock is re-entrant: the acquire inside conversion is then a no-wait.
    const autoPublish =
      account.role === 'PROMOTER' &&
      (await getPromoterVetting(tx, { userId, roleChangedAt: account.roleChangedAt })).vetted;
    if (autoPublish) await acquireDedupLock(tx);

    if (input.venueId) {
      const [venue] = await tx
        .select({ id: venues.id })
        .from(venues)
        .where(eq(venues.id, input.venueId))
        .limit(1);
      if (!venue) {
        throw new ValidationError('Venue not found', { field: 'venueId' });
      }
    }

    const [pending] = await tx
      .select({ total: count() })
      .from(communitySubmissions)
      .where(
        and(
          eq(communitySubmissions.submitterId, userId),
          eq(communitySubmissions.status, 'PENDING'),
        ),
      );
    if ((pending?.total ?? 0) >= MAX_PENDING_SUBMISSIONS_PER_USER) {
      throw new ConflictError(
        'You have too many submissions awaiting review. Please wait for some to be reviewed.',
      );
    }

    const [row] = await tx
      .insert(communitySubmissions)
      .values({
        submitterId: userId,
        eventTitle: input.eventTitle,
        eventStartsAt: input.eventStartsAt,
        venueId: input.venueId ?? null,
        venueNameRaw: input.venueNameRaw ?? null,
        venueAddressRaw: input.venueAddressRaw ?? null,
        artistNames: input.artistNames,
        description: input.description ?? null,
        posterImageUrl: input.posterImageUrl ?? null,
        ticketUrl: input.ticketUrl ?? null,
        sourceUrl: input.sourceUrl ?? null,
        ageRestriction: input.ageRestriction ?? null,
      })
      .returning();
    if (!row) {
      throw new Error('Failed to create submission');
    }

    if (autoPublish && (await tryAutoPublish(tx, row))) {
      return { id: row.id, status: 'APPROVED', createdAt: row.createdAt };
    }

    return { id: row.id, status: row.status, createdAt: row.createdAt };
  });
}

export async function listMySubmissions(
  userId: string,
  opts: MySubmissionsOptions,
): Promise<MySubmissionsResult> {
  const limit = parseLimit(opts.limit);
  const cursorData = opts.cursor ? decodeTimestampIdCursor(opts.cursor, 'createdAt') : undefined;

  const conditions: SQL[] = [eq(communitySubmissions.submitterId, userId)];
  if (opts.status) {
    conditions.push(eq(communitySubmissions.status, opts.status));
  }
  if (cursorData) {
    conditions.push(
      sql`(${communitySubmissions.createdAt}, ${communitySubmissions.id}) < (${cursorData.at}::timestamptz, ${cursorData.id}::uuid)`,
    );
  }

  const rows = await db
    .select()
    .from(communitySubmissions)
    .where(and(...conditions))
    .orderBy(desc(communitySubmissions.createdAt), desc(communitySubmissions.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const cursor =
    hasMore && last ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id }) : null;

  return { data: page.map(toSubmissionView), cursor };
}
