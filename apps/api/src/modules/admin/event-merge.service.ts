import { and, asc, eq, isNull, or, sql } from 'drizzle-orm';
import { db } from '../../db/client';
import { eventMatchCandidates } from '../../db/schema/dedup';
import { eventExternalIds, eventSources, incomingEvents } from '../../db/schema/event-sources';
import { eventArtists, eventGenres, events } from '../../db/schema/events';
import { eventReports } from '../../db/schema/reports';
import { communitySubmissions } from '../../db/schema/submissions';
import { ticketLinks } from '../../db/schema/ticket-links';
import { userEventStates } from '../../db/schema/user-event-states';
import { acquireDedupLock } from '../../dedup/lock';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import { isDeadlockDetected, isUniqueViolation, pgErrorConstraint } from '../../utils/pg-error';
import { logAdminAction, logAdminActions } from './audit';
import {
  PROVENANCE_TRACKED_FIELDS,
  getAdminEvent,
  type AdminEventDetail,
} from './admin-event.service';
import type { MergeEventsInput } from './admin-event.validation';

/**
 * Admin-initiated merge of two canonical events (architecture/dedup-engine.md "Manual Merge"): the
 * event being merged in is folded into the one being kept and then deleted. Its sources, external IDs,
 * ticket links, saved states and pending review candidates are redirected to the kept event, artists
 * and genres are unioned, and any field the admin marked "merge" takes the merged event's value.
 * Listing reports move with it (architecture/design-roles-catalog-moderation.md, F3.5).
 * One transaction on the dedup lock, so it can't interleave with the ingestion pipeline.
 */
export async function mergeEvents(
  adminId: string,
  input: MergeEventsInput,
): Promise<AdminEventDetail> {
  try {
    await runMerge(adminId, input);
  } catch (err) {
    // The transaction has already rolled back. A reporter filing on the kept event at the same moment
    // can collide with a report this merge repoints there: the same one-open-report index, not a bug.
    if (isUniqueViolation(err) && pgErrorConstraint(err) === OPEN_REPORT_UNIQUE) {
      throw new ConflictError('A report was filed on this event during the merge; retry');
    }
    // A report insert that holds a reporter's slot on the kept event while waiting on the merged event's
    // lock can deadlock with step 4 repointing that reporter's report onto the same slot. Retryable.
    if (isDeadlockDetected(err)) {
      throw new ConflictError('Another change was in progress; retry');
    }
    throw err;
  }
  return getAdminEvent(input.keepEventId);
}

const OPEN_REPORT_UNIQUE = 'uq_event_reports_open_per_reporter';
const CONSOLIDATED_NOTE = 'Consolidated after event merge';

async function runMerge(adminId: string, input: MergeEventsInput): Promise<void> {
  const { keepEventId, mergeEventId } = input;

  await db.transaction(async (tx) => {
    // Dedup-lock invariant: while holding this lock, never take a users-row lock stronger
    // than FOR KEY SHARE, and never UPDATE a users row (every UPDATE conflicts with FOR SHARE).
    // createSubmission holds users FOR SHARE and then waits on this lock, so the reverse closes a cycle.
    await acquireDedupLock(tx);

    // Lock order: dedup lock -> merged event FOR UPDATE -> kept event FOR NO KEY UPDATE -> report rows.
    //
    // Merged event, FOR UPDATE: a report insert's FK check takes KEY SHARE on it and doesn't hold the dedup
    // lock. An insert that started earlier commits before this proceeds (and the repoint below sees it); one
    // that starts later waits here, then fails its FK check on the deleted row and maps to 404.
    const [merged] = await tx
      .select()
      .from(events)
      .where(eq(events.id, mergeEventId))
      .limit(1)
      .for('update');
    if (!merged) {
      throw new NotFoundError('Event to merge was not found');
    }
    // Kept event: the read-then-write below must not interleave with a sync's or an admin's edit of it.
    // FOR NO KEY UPDATE, deliberately not FOR UPDATE: the UPDATE below never names a unique-key column
    // (`slug`; the fields an admin can pull over are MERGEABLE_EVENT_FIELDS), so it never needs more than
    // this (no-upgrade rule), and a report insert's FK KEY SHARE on the kept event stays compatible
    // instead of queueing behind the merge.
    const [keep] = await tx
      .select()
      .from(events)
      .where(eq(events.id, keepEventId))
      .limit(1)
      .for('no key update');
    if (!keep) {
      throw new NotFoundError('Event to keep was not found');
    }

    const columns: Record<string, unknown> = {};
    const provenance = { ...((keep.fieldProvenance ?? {}) as Record<string, string>) };
    const takenFromMerged: string[] = [];
    const mergedRow = merged as Record<string, unknown>;
    for (const [field, choice] of Object.entries(input.fieldOverrides ?? {})) {
      if (choice !== 'merge') continue;
      columns[field] = mergedRow[field];
      takenFromMerged.push(field);
      if (PROVENANCE_TRACKED_FIELDS.has(field)) provenance[field] = 'ADMIN';
    }

    const startsAt = (columns.startsAt as Date | undefined) ?? keep.startsAt;
    const endsAt = 'endsAt' in columns ? (columns.endsAt as Date | null) : keep.endsAt;
    if (endsAt && endsAt <= startsAt) {
      throw new ValidationError('The chosen fields would leave endsAt at or before startsAt', {
        field: 'fieldOverrides',
      });
    }

    // Rows that simply change owner.
    await tx
      .update(eventSources)
      .set({ eventId: keepEventId })
      .where(eq(eventSources.eventId, mergeEventId));
    await tx
      .update(eventExternalIds)
      .set({ eventId: keepEventId })
      .where(eq(eventExternalIds.eventId, mergeEventId));
    await tx
      .update(ticketLinks)
      .set({ eventId: keepEventId })
      .where(eq(ticketLinks.eventId, mergeEventId));
    await tx
      .update(eventMatchCandidates)
      .set({ candidateEventId: keepEventId })
      .where(eq(eventMatchCandidates.candidateEventId, mergeEventId));
    // These two foreign keys don't cascade, so they must be repointed before the delete below.
    await tx
      .update(incomingEvents)
      .set({ matchedEventId: keepEventId })
      .where(eq(incomingEvents.matchedEventId, mergeEventId));
    await tx
      .update(communitySubmissions)
      .set({ mergedEventId: keepEventId })
      .where(eq(communitySubmissions.mergedEventId, mergeEventId));

    // Listing reports. event_reports.event_id is NO ACTION, so every row has to leave the merged event
    // before the delete below (a forgotten step fails the merge loudly instead of losing reports).
    const reviewed = {
      status: 'RESOLVED' as const,
      resolution: 'EVENT_MERGED' as const,
      reviewedBy: adminId,
      reviewedAt: new Date(),
    };
    const resolvedColumns = {
      id: eventReports.id,
      eventId: eventReports.eventId,
      reason: eventReports.reason,
    };
    // 1. Answered by this merge: DUPLICATE reports on the merged event that name the kept event (or no
    //    event), and reports on the kept event that name the merged one. A DUPLICATE report naming a third
    //    event is not answered by this merge: step 4 moves it and it stays OPEN.
    const answered = await tx
      .update(eventReports)
      .set(reviewed)
      .where(
        and(
          eq(eventReports.status, 'OPEN'),
          or(
            and(
              eq(eventReports.eventId, mergeEventId),
              eq(eventReports.reason, 'DUPLICATE'),
              or(
                isNull(eventReports.duplicateOfEventId),
                eq(eventReports.duplicateOfEventId, keepEventId),
              ),
            ),
            and(
              eq(eventReports.eventId, keepEventId),
              eq(eventReports.duplicateOfEventId, mergeEventId),
            ),
          ),
        ),
      )
      .returning(resolvedColumns);
    // 2. A reporter with an OPEN report on each event keeps the one on the kept event; closing the other
    //    here avoids the one-open-report-per-reporter violation when step 4 repoints it.
    const consolidated = await tx
      .update(eventReports)
      .set({ ...reviewed, resolutionNote: CONSOLIDATED_NOTE })
      .where(
        and(
          eq(eventReports.status, 'OPEN'),
          eq(eventReports.eventId, mergeEventId),
          sql`${eventReports.reporterId} in (select r.reporter_id from ${eventReports} as r where r.event_id = ${keepEventId} and r.status = 'OPEN')`,
        ),
      )
      .returning(resolvedColumns);
    // 3. Clear the pairs that would point an event at itself once repointed. The CHECK is not deferrable,
    //    so this must run before steps 4 and 5.
    await tx
      .update(eventReports)
      .set({ duplicateOfEventId: null })
      .where(
        or(
          and(
            eq(eventReports.eventId, mergeEventId),
            eq(eventReports.duplicateOfEventId, keepEventId),
          ),
          and(
            eq(eventReports.eventId, keepEventId),
            eq(eventReports.duplicateOfEventId, mergeEventId),
          ),
        ),
      );
    // 4. Every report, whatever its status, moves with the event.
    const moved = await tx
      .update(eventReports)
      .set({ eventId: keepEventId })
      .where(eq(eventReports.eventId, mergeEventId))
      .returning({ id: eventReports.id });
    // 5. Reports on other events that named the merged one as their duplicate now name the kept one.
    // Those events are not locked here, so a bulk resolve on one of them can hold some of these rows. It
    // takes its report rows in id order; take these in id order too, so the two cannot each hold a row the
    // other wants (a bare UPDATE would visit them in physical order).
    await tx
      .select({ id: eventReports.id })
      .from(eventReports)
      .where(eq(eventReports.duplicateOfEventId, mergeEventId))
      .orderBy(asc(eventReports.id))
      .for('update');
    await tx
      .update(eventReports)
      .set({ duplicateOfEventId: keepEventId })
      .where(eq(eventReports.duplicateOfEventId, mergeEventId));
    // 6. One audit row per auto-resolution.
    const autoResolutions = [
      ...answered.map((row) => ({ row, note: null })),
      ...consolidated.map((row) => ({ row, note: CONSOLIDATED_NOTE })),
    ];
    await logAdminActions(
      tx,
      autoResolutions.map(({ row, note }) => ({
        adminId,
        action: 'report_resolved',
        targetType: 'report',
        targetId: row.id,
        details: {
          eventId: row.eventId,
          reason: row.reason,
          resolution: 'EVENT_MERGED',
          note,
          mergedEventId: mergeEventId,
          keptEventId: keepEventId,
        },
      })),
    );

    // Artists: union, keeping the kept event's billing order and appending new names after it.
    const keptArtists = await tx
      .select({ artistId: eventArtists.artistId, sortOrder: eventArtists.sortOrder })
      .from(eventArtists)
      .where(eq(eventArtists.eventId, keepEventId));
    const mergedArtists = await tx
      .select({ artistId: eventArtists.artistId })
      .from(eventArtists)
      .where(eq(eventArtists.eventId, mergeEventId))
      .orderBy(asc(eventArtists.sortOrder));
    const keptArtistIds = new Set(keptArtists.map((row) => row.artistId));
    let nextSortOrder = keptArtists.reduce((max, row) => Math.max(max, row.sortOrder + 1), 0);
    const newArtists = mergedArtists.filter((row) => !keptArtistIds.has(row.artistId));
    if (newArtists.length > 0) {
      await tx.insert(eventArtists).values(
        newArtists.map((row) => ({
          eventId: keepEventId,
          artistId: row.artistId,
          isHeadliner: false,
          sortOrder: nextSortOrder++,
        })),
      );
    }

    const mergedGenres = await tx
      .select({ genreId: eventGenres.genreId })
      .from(eventGenres)
      .where(eq(eventGenres.eventId, mergeEventId));
    if (mergedGenres.length > 0) {
      await tx
        .insert(eventGenres)
        .values(mergedGenres.map((row) => ({ eventId: keepEventId, genreId: row.genreId })))
        .onConflictDoNothing();
    }

    // Saved states: a user who marked both keeps the state they set on the kept event.
    const mergedStates = await tx
      .select({
        userId: userEventStates.userId,
        state: userEventStates.state,
        createdAt: userEventStates.createdAt,
      })
      .from(userEventStates)
      .where(eq(userEventStates.eventId, mergeEventId));
    if (mergedStates.length > 0) {
      await tx
        .insert(userEventStates)
        .values(mergedStates.map((row) => ({ ...row, eventId: keepEventId })))
        .onConflictDoNothing();
    }

    await tx
      .update(events)
      .set({
        ...(columns as Partial<typeof events.$inferInsert>),
        fieldProvenance: provenance,
        artistCount: keptArtistIds.size + newArtists.length,
        minPriceCents: sql`(select min(${ticketLinks.priceMinCents}) from ${ticketLinks} where ${ticketLinks.eventId} = ${keepEventId})`,
        lastVerifiedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(events.id, keepEventId));

    // Everything that mattered has moved; what's left (its own artist/genre/state rows) cascades away.
    await tx.delete(events).where(eq(events.id, mergeEventId));

    await logAdminAction(tx, {
      adminId,
      action: 'merge_events',
      targetType: 'event',
      targetId: keepEventId,
      details: {
        mergedEventId: mergeEventId,
        mergedTitle: merged.title,
        mergedSlug: merged.slug,
        fieldsTakenFromMerged: takenFromMerged,
        reportsMoved: moved.length,
        reportsAutoResolved: autoResolutions.length,
      },
    });
  });
}
