import {
  and,
  asc,
  count,
  desc,
  eq,
  getTableColumns,
  ilike,
  inArray,
  isNotNull,
  isNull,
  sql,
  type SQL,
} from 'drizzle-orm';
import type {
  ConfidenceLevel,
  EventStatus,
  ReferencedDraftConflictDetails,
  SourceType,
  StaleConflictDetails,
} from '@the-drop/types';
import { db } from '../../db/client';
import { artists } from '../../db/schema/artists';
import { eventSources, incomingEvents } from '../../db/schema/event-sources';
import { eventArtists, eventGenres, events } from '../../db/schema/events';
import { genres } from '../../db/schema/genres';
import { eventReports } from '../../db/schema/reports';
import { communitySubmissions } from '../../db/schema/submissions';
import { venues } from '../../db/schema/venues';
import { acquireDedupLock } from '../../dedup/lock';
import { generateEventSlug } from '../../dedup/merger';
import type { DbTx } from '../../dedup/types';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import { decodeTimestampIdCursor, encodeCursor, parseLimit } from '../../utils/pagination';
import { isDeadlockDetected, isForeignKeyViolation, pgErrorConstraint } from '../../utils/pg-error';
import {
  fetchArtistsForEvents,
  fetchGenresForEvents,
  type EventArtistSummary,
  type EventGenreDetail,
  type EventVenueSummary,
} from '../events/event.service';
import { logAdminAction } from './audit';
import type {
  CreateAdminEventInput,
  ListAdminEventsQuery,
  UpdateAdminEventInput,
} from './admin-event.validation';

/** Fields the dedup merge rules weigh by source; an admin edit stamps them ADMIN so syncs stop overwriting them. */
export const PROVENANCE_TRACKED_FIELDS: ReadonlySet<string> = new Set([
  'title',
  'description',
  'imageUrl',
  'startsAt',
  'endsAt',
  'venueId',
  'timezone',
]);

const SCALAR_UPDATE_FIELDS = [
  'title',
  'description',
  'imageUrl',
  'startsAt',
  'endsAt',
  'timezone',
  'venueId',
  'status',
  'ageRestriction',
  'doorTime',
  'reentryPolicy',
  'bagPolicy',
  'prohibitedItems',
  'dressCode',
] as const;

export interface AdminEventSource {
  sourceType: SourceType;
  externalId: string | null;
  sourceUrl: string | null;
  lastSyncedAt: Date;
}

export interface AdminEventListItem {
  id: string;
  title: string;
  slug: string;
  startsAt: Date;
  status: EventStatus;
  venue: { id: string; name: string; city: string; state: string | null } | null;
  artistCount: number;
  primarySource: SourceType;
  confidence: ConfidenceLevel;
  createdAt: Date;
  updatedAt: Date;
  sources: AdminEventSource[];
}

export interface AdminEventDetail {
  id: string;
  title: string;
  slug: string;
  description: string | null;
  imageUrl: string | null;
  startsAt: Date;
  endsAt: Date | null;
  timezone: string;
  status: EventStatus;
  venue: EventVenueSummary | null;
  artists: EventArtistSummary[];
  genres: EventGenreDetail[];
  ageRestriction: string | null;
  doorTime: string | null;
  reentryPolicy: string | null;
  bagPolicy: string | null;
  prohibitedItems: string | null;
  dressCode: string | null;
  primarySource: SourceType;
  confidence: ConfidenceLevel;
  fieldProvenance: Record<string, string>;
  lastVerifiedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  sources: AdminEventSource[];
}

export interface ListAdminEventsResult {
  data: AdminEventListItem[];
  cursor: string | null;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

async function fetchSources(eventIds: string[]): Promise<Map<string, AdminEventSource[]>> {
  const result = new Map<string, AdminEventSource[]>();
  if (eventIds.length === 0) return result;

  const rows = await db
    .select({
      eventId: eventSources.eventId,
      sourceType: eventSources.sourceType,
      externalId: eventSources.externalId,
      sourceUrl: eventSources.sourceUrl,
      lastSyncedAt: eventSources.lastSyncedAt,
    })
    .from(eventSources)
    .where(inArray(eventSources.eventId, eventIds))
    .orderBy(asc(eventSources.createdAt));

  for (const row of rows) {
    const list = result.get(row.eventId) ?? [];
    list.push({
      sourceType: row.sourceType,
      externalId: row.externalId,
      sourceUrl: row.sourceUrl,
      lastSyncedAt: row.lastSyncedAt,
    });
    result.set(row.eventId, list);
  }
  return result;
}

/** Unlike the public event endpoints, admins can see DRAFT and CANCELLED events. */
export async function listAdminEvents(opts: ListAdminEventsQuery): Promise<ListAdminEventsResult> {
  const limit = parseLimit(opts.limit);
  const cursorData = opts.cursor ? decodeTimestampIdCursor(opts.cursor, 'createdAt') : undefined;

  const conditions: SQL[] = [];
  if (opts.q) {
    conditions.push(ilike(events.title, `%${escapeLike(opts.q)}%`));
  }
  if (opts.status) {
    conditions.push(eq(events.status, opts.status));
  }
  if (opts.stale === true) {
    conditions.push(isNotNull(events.staleFlaggedAt));
  } else if (opts.stale === false) {
    conditions.push(isNull(events.staleFlaggedAt));
  }
  if (cursorData) {
    conditions.push(
      sql`(${events.createdAt}, ${events.id}) < (${cursorData.at}::timestamptz, ${cursorData.id}::uuid)`,
    );
  }

  const rows = await db
    .select({
      id: events.id,
      title: events.title,
      slug: events.slug,
      startsAt: events.startsAt,
      status: events.status,
      artistCount: events.artistCount,
      primarySource: events.primarySource,
      confidence: events.confidence,
      createdAt: events.createdAt,
      updatedAt: events.updatedAt,
      venueId: venues.id,
      venueName: venues.name,
      venueCity: venues.city,
      venueState: venues.state,
    })
    .from(events)
    .leftJoin(venues, eq(venues.id, events.venueId))
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const sourcesByEvent = await fetchSources(page.map((row) => row.id));

  const data: AdminEventListItem[] = page.map((row) => ({
    id: row.id,
    title: row.title,
    slug: row.slug,
    startsAt: row.startsAt,
    status: row.status,
    venue: row.venueId
      ? { id: row.venueId, name: row.venueName!, city: row.venueCity!, state: row.venueState }
      : null,
    artistCount: row.artistCount,
    primarySource: row.primarySource,
    confidence: row.confidence,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    sources: sourcesByEvent.get(row.id) ?? [],
  }));

  const last = page[page.length - 1];
  const cursor =
    hasMore && last ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.id }) : null;

  return { data, cursor };
}

// The full-text search vector is maintained by a trigger and is never returned, so don't fetch it.
const { searchVector: _searchVector, ...adminEventColumns } = getTableColumns(events);

export async function getAdminEvent(eventId: string): Promise<AdminEventDetail> {
  const [row] = await db
    .select({
      event: adminEventColumns,
      venueId: venues.id,
      venueName: venues.name,
      venueSlug: venues.slug,
      venueCity: venues.city,
      venueState: venues.state,
    })
    .from(events)
    .leftJoin(venues, eq(venues.id, events.venueId))
    .where(eq(events.id, eventId))
    .limit(1);
  if (!row) {
    throw new NotFoundError('Event not found');
  }

  const [artistsByEvent, genresByEvent, sourcesByEvent] = await Promise.all([
    fetchArtistsForEvents([eventId]),
    fetchGenresForEvents([eventId]),
    fetchSources([eventId]),
  ]);
  const event = row.event;

  return {
    id: event.id,
    title: event.title,
    slug: event.slug,
    description: event.description,
    imageUrl: event.imageUrl,
    startsAt: event.startsAt,
    endsAt: event.endsAt,
    timezone: event.timezone,
    status: event.status,
    venue: row.venueId
      ? {
          id: row.venueId,
          name: row.venueName!,
          slug: row.venueSlug!,
          city: row.venueCity!,
          state: row.venueState,
        }
      : null,
    artists: artistsByEvent.get(eventId) ?? [],
    genres: genresByEvent.get(eventId) ?? [],
    ageRestriction: event.ageRestriction,
    doorTime: event.doorTime,
    reentryPolicy: event.reentryPolicy,
    bagPolicy: event.bagPolicy,
    prohibitedItems: event.prohibitedItems,
    dressCode: event.dressCode,
    primarySource: event.primarySource,
    confidence: event.confidence,
    fieldProvenance: (event.fieldProvenance ?? {}) as Record<string, string>,
    lastVerifiedAt: event.lastVerifiedAt,
    createdAt: event.createdAt,
    updatedAt: event.updatedAt,
    sources: sourcesByEvent.get(eventId) ?? [],
  };
}

/**
 * Rejects a request that references a venue, artist or genre that doesn't exist, naming the missing IDs.
 * Returns the referenced venue's timezone (null when the venue has none, undefined when no venue was given),
 * so callers can derive an event's timezone from it.
 */
async function assertReferencesExist(
  tx: Pick<DbTx, 'select'>,
  refs: { venueId?: string | null; artistIds?: string[]; genreIds?: string[] },
): Promise<string | null | undefined> {
  let venueTimezone: string | null | undefined;
  if (refs.venueId) {
    const [venue] = await tx
      .select({ id: venues.id, timezone: venues.timezone })
      .from(venues)
      .where(eq(venues.id, refs.venueId))
      .limit(1);
    if (!venue) {
      throw new ValidationError('Venue not found', { field: 'venueId' });
    }
    venueTimezone = venue.timezone ?? null;
  }
  if (refs.artistIds && refs.artistIds.length > 0) {
    const found = await tx
      .select({ id: artists.id })
      .from(artists)
      .where(inArray(artists.id, refs.artistIds));
    const known = new Set(found.map((row) => row.id));
    const missing = refs.artistIds.filter((id) => !known.has(id));
    if (missing.length > 0) {
      throw new ValidationError('Unknown artist IDs', { field: 'artistIds', missing });
    }
  }
  if (refs.genreIds && refs.genreIds.length > 0) {
    const found = await tx
      .select({ id: genres.id })
      .from(genres)
      .where(inArray(genres.id, refs.genreIds));
    const known = new Set(found.map((row) => row.id));
    const missing = refs.genreIds.filter((id) => !known.has(id));
    if (missing.length > 0) {
      throw new ValidationError('Unknown genre IDs', { field: 'genreIds', missing });
    }
  }
  return venueTimezone;
}

type References = Parameters<typeof assertReferencesExist>[1];

const LATE_FK_REFS: Record<string, (refs: References) => References> = {
  events_venue_id_venues_id_fk: (refs) => ({ venueId: refs.venueId }),
  event_artists_artist_id_artists_id_fk: (refs) => ({ artistIds: refs.artistIds }),
  event_genres_genre_id_genres_id_fk: (refs) => ({ genreIds: refs.genreIds }),
};

/**
 * A venue, artist or genre deleted between the existence check and the write fails the FK. Runs outside the
 * rolled-back transaction: re-runs the check for that reference so the caller gets the exact 400 the check
 * gives (same message, field and missing IDs). A deadlock victim is a retryable 409.
 */
async function mapEventWriteError(err: unknown, refs: References): Promise<unknown> {
  if (isDeadlockDetected(err)) {
    return new ConflictError('Another change was in progress; retry');
  }
  if (isForeignKeyViolation(err)) {
    const only = LATE_FK_REFS[pgErrorConstraint(err) ?? ''];
    if (only) {
      try {
        await assertReferencesExist(db, only(refs));
      } catch (check) {
        return check;
      }
    }
  }
  return err;
}

/** The first artist listed is the headliner; list order is the billing order. */
async function replaceArtists(tx: DbTx, eventId: string, artistIds: string[]): Promise<void> {
  await tx.delete(eventArtists).where(eq(eventArtists.eventId, eventId));
  if (artistIds.length > 0) {
    await tx.insert(eventArtists).values(
      artistIds.map((artistId, index) => ({
        eventId,
        artistId,
        isHeadliner: index === 0,
        sortOrder: index,
      })),
    );
  }
  await tx.update(events).set({ artistCount: artistIds.length }).where(eq(events.id, eventId));
}

async function replaceGenres(tx: DbTx, eventId: string, genreIds: string[]): Promise<void> {
  await tx.delete(eventGenres).where(eq(eventGenres.eventId, eventId));
  if (genreIds.length > 0) {
    await tx.insert(eventGenres).values(genreIds.map((genreId) => ({ eventId, genreId })));
  }
}

export async function createAdminEvent(
  adminId: string,
  input: CreateAdminEventInput,
): Promise<AdminEventDetail> {
  const refs: References = {
    venueId: input.venueId,
    artistIds: input.artistIds,
    genreIds: input.genreIds,
  };
  let eventId: string;
  try {
    eventId = await insertAdminEvent(adminId, input, refs);
  } catch (err) {
    throw await mapEventWriteError(err, refs);
  }
  return getAdminEvent(eventId);
}

async function insertAdminEvent(
  adminId: string,
  input: CreateAdminEventInput,
  refs: References,
): Promise<string> {
  return db.transaction(async (tx) => {
    const venueTimezone = await assertReferencesExist(tx, refs);

    const provenance: Record<string, string> = { title: 'ADMIN', startsAt: 'ADMIN' };
    // An explicit timezone is admin-owned. Otherwise copy the venue's current one, unstamped; with neither,
    // the column default applies. Unstamped does not mean it keeps following the venue: admin-created
    // events are ADMIN-sourced and the sync cascade skips them, so only a later admin edit changes it.
    const eventTimezone = input.timezone ?? venueTimezone ?? undefined;
    if (input.timezone) provenance.timezone = 'ADMIN';
    if (input.endsAt) provenance.endsAt = 'ADMIN';
    if (input.description) provenance.description = 'ADMIN';
    if (input.imageUrl) provenance.imageUrl = 'ADMIN';
    if (input.venueId) provenance.venueId = 'ADMIN';

    const slug = await generateEventSlug(tx, input.title, input.startsAt);
    const [created] = await tx
      .insert(events)
      .values({
        title: input.title,
        slug,
        description: input.description ?? null,
        imageUrl: input.imageUrl ?? null,
        startsAt: input.startsAt,
        endsAt: input.endsAt ?? null,
        ...(eventTimezone ? { timezone: eventTimezone } : {}),
        venueId: input.venueId ?? null,
        status: input.status,
        ageRestriction: input.ageRestriction ?? null,
        doorTime: input.doorTime ?? null,
        reentryPolicy: input.reentryPolicy ?? null,
        bagPolicy: input.bagPolicy ?? null,
        prohibitedItems: input.prohibitedItems ?? null,
        dressCode: input.dressCode ?? null,
        primarySource: 'ADMIN',
        confidence: 'ADMIN_VERIFIED',
        fieldProvenance: provenance,
        lastVerifiedAt: new Date(),
      })
      .returning({ id: events.id });
    if (!created) {
      throw new Error('Failed to create event');
    }

    await replaceArtists(tx, created.id, input.artistIds);
    await replaceGenres(tx, created.id, input.genreIds);

    await logAdminAction(tx, {
      adminId,
      action: 'create_event',
      targetType: 'event',
      targetId: created.id,
      details: { title: input.title, status: input.status },
    });
    return created.id;
  });
}

function comparable(value: unknown): unknown {
  return value instanceof Date ? value.getTime() : value;
}

function serializable(value: unknown): unknown {
  return value instanceof Date ? value.toISOString() : value;
}

export async function updateAdminEvent(
  adminId: string,
  eventId: string,
  input: UpdateAdminEventInput,
): Promise<AdminEventDetail> {
  try {
    await applyAdminEventUpdate(adminId, eventId, input);
  } catch (err) {
    throw await mapEventWriteError(err, {
      venueId: input.venueId,
      artistIds: input.artistIds,
      genreIds: input.genreIds,
    });
  }
  return getAdminEvent(eventId);
}

async function applyAdminEventUpdate(
  adminId: string,
  eventId: string,
  input: UpdateAdminEventInput,
): Promise<void> {
  await db.transaction(async (tx) => {
    // Naming a venue means the FK check will KEY SHARE it, and the venue-timezone sync and the venue
    // admin writes hold the dedup lock while they lock venue rows. Dedup lock first, before any row lock.
    if (input.venueId !== undefined) await acquireDedupLock(tx);
    // The lock makes the STALE check and the write one step: a sync can't commit between them.
    const [existing] = await tx
      .select()
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1)
      .for('no key update');
    if (!existing) {
      throw new NotFoundError('Event not found');
    }
    // Instants, not strings: the client's ISO text may differ in offset or fraction digits.
    if (existing.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()) {
      const details: StaleConflictDetails = {
        reason: 'STALE',
        updatedAt: existing.updatedAt.toISOString(),
      };
      throw new ConflictError('Event was changed since it was loaded', details);
    }

    const venueTimezone = await assertReferencesExist(tx, {
      venueId: input.venueId,
      artistIds: input.artistIds,
      genreIds: input.genreIds,
    });

    const startsAt = input.startsAt ?? existing.startsAt;
    const endsAt = input.endsAt !== undefined ? input.endsAt : existing.endsAt;
    if (endsAt && endsAt <= startsAt) {
      throw new ValidationError('endsAt must be after startsAt', { field: 'endsAt' });
    }

    const columns: Record<string, unknown> = {};
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    const provenance = { ...((existing.fieldProvenance ?? {}) as Record<string, string>) };
    const current = existing as Record<string, unknown>;

    // No timezone sent, a new venue, and a timezone nobody has claimed: follow the new venue (unstamped).
    // A venue with no timezone, or detaching the venue, leaves the timezone as it is.
    const venueChanged = input.venueId !== undefined && input.venueId !== existing.venueId;
    const derivedTimezone =
      input.timezone === undefined && venueChanged && provenance.timezone === undefined
        ? venueTimezone
        : undefined;

    for (const field of SCALAR_UPDATE_FIELDS) {
      const next =
        field === 'timezone' ? (input.timezone ?? derivedTimezone ?? undefined) : input[field];
      if (next === undefined || comparable(next) === comparable(current[field])) continue;
      columns[field] = next;
      changes[field] = { from: serializable(current[field]), to: serializable(next) };
      const derived = field === 'timezone' && input.timezone === undefined;
      if (PROVENANCE_TRACKED_FIELDS.has(field) && !derived) provenance[field] = 'ADMIN';
    }

    let artistsChanged = false;
    if (input.artistIds !== undefined) {
      const rows = await tx
        .select({ artistId: eventArtists.artistId })
        .from(eventArtists)
        .where(eq(eventArtists.eventId, eventId))
        .orderBy(asc(eventArtists.sortOrder));
      artistsChanged = rows.map((row) => row.artistId).join() !== input.artistIds.join();
    }

    let genresChanged = false;
    if (input.genreIds !== undefined) {
      const rows = await tx
        .select({ genreId: eventGenres.genreId })
        .from(eventGenres)
        .where(eq(eventGenres.eventId, eventId));
      const currentIds = new Set(rows.map((row) => row.genreId));
      genresChanged =
        currentIds.size !== input.genreIds.length ||
        input.genreIds.some((id) => !currentIds.has(id));
    }

    if (Object.keys(columns).length === 0 && !artistsChanged && !genresChanged) {
      return;
    }

    await tx
      .update(events)
      .set({
        ...(columns as Partial<typeof events.$inferInsert>),
        fieldProvenance: provenance,
        lastVerifiedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(events.id, eventId));

    if (artistsChanged) await replaceArtists(tx, eventId, input.artistIds!);
    if (genresChanged) await replaceGenres(tx, eventId, input.genreIds!);

    await logAdminAction(tx, {
      adminId,
      action: 'update_event',
      targetType: 'event',
      targetId: eventId,
      details: {
        changes,
        ...(artistsChanged ? { artistIds: input.artistIds } : {}),
        ...(genresChanged ? { genreIds: input.genreIds } : {}),
      },
    });
  });
}

/**
 * A draft that nothing else points at is deleted outright. A draft that ingestion records, submissions
 * or listing reports still point at is a 409 and stays a draft: cancelling it would publish a hidden
 * (possibly spam) listing as a CANCELLED page and notify everyone who saved it. Any other status is
 * cancelled instead of deleted, so history stays intact. Nothing is audited on the 409.
 */
export async function deleteAdminEvent(adminId: string, eventId: string): Promise<void> {
  try {
    await applyAdminEventDelete(adminId, eventId);
  } catch (err) {
    // The victim has rolled back and written nothing (a merge or a report insert held the other end).
    if (isDeadlockDetected(err)) {
      throw new ConflictError('Another change was in progress; retry');
    }
    throw err;
  }
}

async function applyAdminEventDelete(adminId: string, eventId: string): Promise<void> {
  await db.transaction(async (tx) => {
    // Lock order: dedup lock -> event row FOR UPDATE. The dedup lock is the first statement: the pipeline
    // holds it while it merges into a DRAFT, and its FOR NO KEY UPDATE on this row would otherwise wait
    // on our delete, find no row, and mark its record FAILED (never retried). With the lock first, the
    // pipeline either commits first (its matched_event_id is counted below: 409) or runs after (no row).
    await acquireDedupLock(tx);
    // FOR UPDATE before the reference counts, so they can't go stale before the delete: a report insert's
    // FK check takes KEY SHARE on this row. One that started earlier commits before this lock is granted
    // and is counted below (409); one that starts later waits for this transaction, then fails its FK
    // check on the deleted row and maps to 404. Without the lock a report could commit between the
    // count and the delete and the delete would fail on the NO ACTION FK with a 500.
    const [event] = await tx
      .select({ id: events.id, title: events.title, status: events.status })
      .from(events)
      .where(eq(events.id, eventId))
      .limit(1)
      .for('update');
    if (!event) {
      throw new NotFoundError('Event not found');
    }

    let mode: 'deleted' | 'cancelled' = 'cancelled';
    if (event.status === 'DRAFT') {
      const [ingested] = await tx
        .select({ total: count() })
        .from(incomingEvents)
        .where(eq(incomingEvents.matchedEventId, eventId));
      const [submitted] = await tx
        .select({ total: count() })
        .from(communitySubmissions)
        .where(eq(communitySubmissions.mergedEventId, eventId));
      // Any report counts, whatever its status or whether it names this event as the duplicate target
      // (that FK is SET NULL, so only event_id can block the delete).
      const [reported] = await tx
        .select({ total: count() })
        .from(eventReports)
        .where(eq(eventReports.eventId, eventId));
      const ingestionCount = ingested?.total ?? 0;
      const submissionCount = submitted?.total ?? 0;
      const reportCount = reported?.total ?? 0;
      if (ingestionCount + submissionCount + reportCount > 0) {
        const details: ReferencedDraftConflictDetails = {
          reason: 'REFERENCED_DRAFT',
          ingestionCount,
          submissionCount,
          reportCount,
        };
        throw new ConflictError(
          `This draft is linked to ${ingestionCount} ingestion records / ${submissionCount} submissions / ${reportCount} reports, so it can't be deleted. It stays unpublished.`,
          details,
        );
      }
      mode = 'deleted';
    }

    if (mode === 'deleted') {
      await tx.delete(events).where(eq(events.id, eventId));
    } else {
      await tx
        .update(events)
        .set({ status: 'CANCELLED', updatedAt: new Date() })
        .where(eq(events.id, eventId));
    }

    await logAdminAction(tx, {
      adminId,
      action: 'delete_event',
      targetType: 'event',
      targetId: eventId,
      details: { title: event.title, previousStatus: event.status, mode },
    });
  });
}
