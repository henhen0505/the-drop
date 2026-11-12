import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  gte,
  ilike,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type {
  AdminVenueDetail,
  AdminVenueField,
  AdminVenueListItem,
  DuplicateConflictDetails,
  SourceType,
  StaleConflictDetails,
  VenueReferencedConflictDetails,
  VenueSlugConflictDetails,
} from '@the-drop/types';
import { db } from '../../db/client';
import { events } from '../../db/schema/events';
import { communitySubmissions } from '../../db/schema/submissions';
import { venues } from '../../db/schema/venues';
import { VENUE_REUSE_THRESHOLD } from '../../dedup/config';
import { acquireDedupLock } from '../../dedup/lock';
import { normalize } from '../../dedup/normalizer';
import { trigramSimilarity } from '../../dedup/similarity';
import type { DbTx } from '../../dedup/types';
import { syncVenueTimezoneToEvents } from '../../dedup/venue-matcher';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import { decodeCursor, encodeCursor, parseLimit } from '../../utils/pagination';
import { pgErrorCode } from '../../utils/pg-error';
import { slugify, slugifyWithSuffix } from '../../utils/slug';
import { mapVenueWriteError } from '../venues/venue-write-errors';
import type {
  CreateAdminVenueInput,
  ListAdminVenuesQuery,
  UpdateAdminVenueInput,
} from './admin-venue.validation';
import { logAdminAction } from './audit';

/*
 * Admin venue create, edit and delete (architecture/design-roles-catalog-moderation.md F2.5).
 *
 * Lock order, always: the dedup advisory lock first, before any row lock (an FK's KEY SHARE
 * included), then the venue row, then (for a timezone change) the venue's event rows. Every writer
 * that takes the dedup lock follows it: createSubmission takes it before its insert, and an event
 * edit that names a venue takes it before reading the event. The one exception is createSubmission's
 * users FOR SHARE, which comes first. That is safe only because nothing holding the dedup lock
 * updates a users row or locks one harder than the FOR KEY SHARE an audit insert takes, and the
 * role-change path never takes the dedup lock.
 *
 * No writer of `venues` upgrades a row lock it already holds. The row has BEFORE UPDATE triggers, so
 * Postgres picks the lock strength from the columns named in SET, changed or not. slug,
 * ticketmaster_id and seatgeek_id are the unique columns: a body that names slug takes FOR UPDATE in
 * its locked read, and every other body must leave them out of SET and keeps FOR NO KEY UPDATE, so
 * FK inserts from events and submissions are not held up. The Ticketmaster and SeatGeek ids are not
 * writable here at all (the schema rejects them, and SET is built from EDITABLE_FIELDS).
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DUPLICATE_MATCHES = 10;

/** Scalar columns an edit can set. slug goes in SET only when it changes. */
const EDITABLE_FIELDS = [
  'name',
  'slug',
  'address',
  'city',
  'state',
  'country',
  'postalCode',
  'latitude',
  'longitude',
  'timezone',
  'capacity',
  'venueType',
  'imageUrl',
  'typicalAgeRestriction',
  'typicalBagPolicy',
] as const;

// Compile-time check that the list and the shared AdminVenueField type name the same fields.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const editableMatchesType: Same<(typeof EDITABLE_FIELDS)[number], AdminVenueField> = true;
void editableMatchesType;

// The venue fill treats the coordinates as one field, so an edit to either owns both.
const COORDINATE_FIELDS = ['latitude', 'longitude'] as const;

const { searchVector: _searchVector, ...venueColumns } = getTableColumns(venues);

/** updated_at as ISO text at full microsecond precision (a JS Date would drop the last three digits). */
const updatedAtMicros = sql<string>`to_char(${venues.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * SQL that is true when the row's updated_at is the version the client loaded. A token we issued has
 * six fractional digits and is compared exactly. A token with three or fewer digits (a client that
 * went through a JS Date) is compared at millisecond precision: it never gives a false STALE, but
 * cannot tell two writes in one millisecond apart.
 */
function matchesExpectedUpdatedAt(token: string): SQL<boolean> {
  const fractionDigits = /\.(\d+)/.exec(token)?.[1]?.length ?? 0;
  return fractionDigits > 3
    ? sql<boolean>`${venues.updatedAt} = ${token}::timestamptz`
    : sql<boolean>`date_trunc('milliseconds', ${venues.updatedAt}) = ${token}::timestamptz`;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

type Provenance = Record<string, SourceType>;

function provenanceOf(value: unknown): Provenance {
  return (value ?? {}) as Provenance;
}

function sameProvenance(a: Provenance, b: Provenance): boolean {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key]);
}

/** The fields an admin owns: explicit 'ADMIN' keys only, never primarySource or confidence. */
function lockedFields(fp: Readonly<Record<string, unknown>>): AdminVenueField[] {
  return EDITABLE_FIELDS.filter((field) => fp[field] === 'ADMIN');
}

// --- reads ---

interface VenueCursor {
  name: string;
  id: string;
}

function decodeVenueCursor(cursor: string): VenueCursor {
  const decoded = decodeCursor<{ name?: unknown; id?: unknown }>(cursor);
  if (
    typeof decoded.name !== 'string' ||
    typeof decoded.id !== 'string' ||
    !UUID_PATTERN.test(decoded.id)
  ) {
    throw new ValidationError('Invalid pagination cursor', { field: 'cursor' });
  }
  return { name: decoded.name, id: decoded.id };
}

export interface ListAdminVenuesResult {
  data: AdminVenueListItem[];
  cursor: string | null;
}

export async function listAdminVenues(opts: ListAdminVenuesQuery): Promise<ListAdminVenuesResult> {
  const limit = parseLimit(opts.limit);
  const cursorData = opts.cursor ? decodeVenueCursor(opts.cursor) : undefined;

  const conditions: SQL[] = [];
  if (opts.q) conditions.push(ilike(venues.name, `%${escapeLike(opts.q)}%`));
  if (opts.city) conditions.push(sql`lower(${venues.city}) = ${opts.city.toLowerCase()}`);
  if (opts.state) conditions.push(eq(venues.state, opts.state));
  if (opts.missing === 'coordinates') {
    conditions.push(or(isNull(venues.latitude), isNull(venues.longitude))!);
  }
  if (opts.missing === 'timezone') conditions.push(isNull(venues.timezone));
  if (cursorData) {
    conditions.push(
      sql`(${venues.name}, ${venues.id}) > (${cursorData.name}, ${cursorData.id}::uuid)`,
    );
  }

  const rows = await db
    .select({
      id: venues.id,
      name: venues.name,
      slug: venues.slug,
      city: venues.city,
      state: venues.state,
      country: venues.country,
      ticketmasterId: venues.ticketmasterId,
      seatgeekId: venues.seatgeekId,
      latitude: venues.latitude,
      longitude: venues.longitude,
      timezone: venues.timezone,
      primarySource: venues.primarySource,
      confidence: venues.confidence,
      eventCount: sql<number>`(select count(*)::int from ${events} where ${events.venueId} = ${venues.id})`,
      fieldProvenance: venues.fieldProvenance,
      updatedAt: updatedAtMicros,
    })
    .from(venues)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(venues.name), asc(venues.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const data = page.map(({ fieldProvenance, ...row }): AdminVenueListItem => ({
    ...row,
    lockedFields: lockedFields(provenanceOf(fieldProvenance)),
  }));

  const last = page[page.length - 1];
  const cursor = hasMore && last ? encodeCursor({ name: last.name, id: last.id }) : null;
  return { data, cursor };
}

export async function getAdminVenue(venueId: string): Promise<AdminVenueDetail> {
  const [row] = await db
    .select({ ...venueColumns, updatedAt: updatedAtMicros })
    .from(venues)
    .where(eq(venues.id, venueId))
    .limit(1);
  if (!row) throw new NotFoundError('Venue not found');

  const [[eventTotal], [upcoming], [submissions]] = await Promise.all([
    db.select({ value: count() }).from(events).where(eq(events.venueId, venueId)),
    db
      .select({ value: count() })
      .from(events)
      .where(
        and(
          eq(events.venueId, venueId),
          eq(events.status, 'PUBLISHED'),
          gte(events.startsAt, sql`now()`),
        ),
      ),
    db
      .select({ value: count() })
      .from(communitySubmissions)
      .where(eq(communitySubmissions.venueId, venueId)),
  ]);

  const fieldProvenance = provenanceOf(row.fieldProvenance);
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    address: row.address,
    city: row.city,
    state: row.state,
    country: row.country,
    postalCode: row.postalCode,
    latitude: row.latitude,
    longitude: row.longitude,
    timezone: row.timezone,
    capacity: row.capacity,
    venueType: row.venueType,
    imageUrl: row.imageUrl,
    typicalAgeRestriction: row.typicalAgeRestriction,
    typicalBagPolicy: row.typicalBagPolicy,
    ticketmasterId: row.ticketmasterId,
    seatgeekId: row.seatgeekId,
    primarySource: row.primarySource,
    sourceUrl: row.sourceUrl,
    confidence: row.confidence,
    fieldProvenance,
    lockedFields: lockedFields(fieldProvenance),
    eventCount: eventTotal?.value ?? 0,
    upcomingEventCount: upcoming?.value ?? 0,
    submissionCount: submissions?.value ?? 0,
    lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt,
  };
}

// --- shared write helpers ---

/** Throws a 409 naming the venue that already holds the slug. */
async function assertSlugFree(tx: DbTx, slug: string, excludeId?: string): Promise<void> {
  const [holder] = await tx
    .select({ id: venues.id })
    .from(venues)
    .where(and(eq(venues.slug, slug), excludeId ? ne(venues.id, excludeId) : undefined))
    .limit(1);
  if (holder) {
    const details: VenueSlugConflictDetails = { field: 'slug', venueId: holder.id };
    throw new ConflictError('That slug is already in use', details);
  }
}

/**
 * Throws a 409 DUPLICATE_VENUE when another venue in the same city would clear the dedup engine's
 * reuse threshold against this name. Same scoring as resolveVenue: if two venues both clear it,
 * the pipeline attaches future events to whichever scores higher, or to an arbitrary one on a tie.
 */
async function assertNoDuplicateVenue(
  tx: DbTx,
  check: { name: string; city: string; excludeId?: string },
): Promise<void> {
  const inCity = await tx
    .select({ id: venues.id, name: venues.name, city: venues.city })
    .from(venues)
    .where(
      and(
        sql`lower(${venues.city}) = ${check.city.toLowerCase()}`,
        check.excludeId ? ne(venues.id, check.excludeId) : undefined,
      ),
    );

  const wanted = normalize(check.name, 'venue');
  const matches = inCity
    .map((venue) => ({
      id: venue.id,
      name: venue.name,
      city: venue.city,
      similarity: trigramSimilarity(wanted, normalize(venue.name, 'venue')),
    }))
    .filter((match) => match.similarity >= VENUE_REUSE_THRESHOLD)
    .sort((a, b) => b.similarity - a.similarity || a.name.localeCompare(b.name))
    .slice(0, MAX_DUPLICATE_MATCHES)
    .map((match) => ({ ...match, similarity: Math.round(match.similarity * 1000) / 1000 }));

  if (matches.length > 0) {
    const details: DuplicateConflictDetails = { reason: 'DUPLICATE_VENUE', matches };
    throw new ConflictError('Another venue in this city has a very similar name', details);
  }
}

async function deriveSlug(tx: DbTx, name: string): Promise<string> {
  let base: string;
  try {
    base = slugify(name);
  } catch {
    // An all-non-Latin name has no ASCII slug.
    return slugifyWithSuffix('venue');
  }
  if (UUID_PATTERN.test(base)) return slugifyWithSuffix(name); // would read as an id in the public lookup
  const [taken] = await tx
    .select({ id: venues.id })
    .from(venues)
    .where(eq(venues.slug, base))
    .limit(1);
  return taken ? slugifyWithSuffix(name) : base;
}

// --- create ---

export async function createAdminVenue(
  adminId: string,
  input: CreateAdminVenueInput,
): Promise<AdminVenueDetail> {
  let venueId: string;
  try {
    venueId = await db.transaction(async (tx) => {
      await acquireDedupLock(tx);
      if (input.slug !== undefined) await assertSlugFree(tx, input.slug);
      if (input.confirmDuplicate !== true) {
        await assertNoDuplicateVenue(tx, { name: input.name, city: input.city });
      }

      const slug = input.slug ?? (await deriveSlug(tx, input.name));
      const provenance: Provenance = { name: 'ADMIN', city: 'ADMIN' };
      for (const field of EDITABLE_FIELDS) {
        if (input[field] !== undefined) provenance[field] = 'ADMIN';
      }

      const snapshot = {
        name: input.name,
        slug,
        address: input.address ?? null,
        city: input.city,
        state: input.state ?? null,
        country: input.country ?? 'US',
        postalCode: input.postalCode ?? null,
        latitude: input.latitude ?? null,
        longitude: input.longitude ?? null,
        timezone: input.timezone ?? null,
        capacity: input.capacity ?? null,
        venueType: input.venueType ?? null,
        imageUrl: input.imageUrl ?? null,
        typicalAgeRestriction: input.typicalAgeRestriction ?? null,
        typicalBagPolicy: input.typicalBagPolicy ?? null,
      };
      const [created] = await tx
        .insert(venues)
        .values({
          ...snapshot,
          primarySource: 'ADMIN',
          confidence: 'ADMIN_VERIFIED',
          fieldProvenance: provenance,
          lastVerifiedAt: new Date(),
        })
        .returning({ id: venues.id });
      if (!created) throw new Error('Failed to create venue');

      await logAdminAction(tx, {
        adminId,
        action: 'create_venue',
        targetType: 'venue',
        targetId: created.id,
        details: snapshot,
      });
      return created.id;
    });
  } catch (err) {
    throw mapVenueWriteError(err);
  }

  return getAdminVenue(venueId);
}

// --- update ---

export async function updateAdminVenue(
  adminId: string,
  venueId: string,
  input: UpdateAdminVenueInput,
): Promise<AdminVenueDetail> {
  // The body decides the row lock up front, because the UPDATE cannot be allowed to upgrade it later.
  // A body that names slug may put it in SET, which needs FOR UPDATE strength; any other body leaves
  // slug out of SET and keeps FOR NO KEY UPDATE, so FK inserts from events and submissions get through.
  const namesUniqueField = input.slug !== undefined;

  try {
    await db.transaction(async (tx) => {
      await acquireDedupLock(tx);

      // The lock makes the stale check and the write one step: a sync cannot commit between them.
      const [existing] = await tx
        .select({
          ...venueColumns,
          updatedAt: updatedAtMicros,
          matchesExpected: matchesExpectedUpdatedAt(input.expectedUpdatedAt),
        })
        .from(venues)
        .where(eq(venues.id, venueId))
        .limit(1)
        .for(namesUniqueField ? 'update' : 'no key update');
      if (!existing) throw new NotFoundError('Venue not found');
      if (!existing.matchesExpected) {
        const details: StaleConflictDetails = { reason: 'STALE', updatedAt: existing.updatedAt };
        throw new ConflictError('This venue changed since you opened it', details);
      }

      const columns: Record<string, unknown> = {};
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      const changed: AdminVenueField[] = [];
      for (const field of EDITABLE_FIELDS) {
        const next = input[field];
        if (next === undefined || next === existing[field]) continue;
        columns[field] = next;
        changes[field] = { from: existing[field], to: next };
        changed.push(field);
      }
      if (changed.length === 0) return;

      const latitude = 'latitude' in columns ? columns.latitude : existing.latitude;
      const longitude = 'longitude' in columns ? columns.longitude : existing.longitude;
      if ((latitude === null) !== (longitude === null)) {
        throw new ValidationError('Latitude and longitude must both be set or both be cleared', {
          field: latitude === null ? 'latitude' : 'longitude',
        });
      }

      if (typeof columns.slug === 'string') await assertSlugFree(tx, columns.slug, venueId);
      if (
        input.confirmDuplicate !== true &&
        (columns.name !== undefined || columns.city !== undefined)
      ) {
        await assertNoDuplicateVenue(tx, {
          name: (columns.name as string | undefined) ?? existing.name,
          city: (columns.city as string | undefined) ?? existing.city,
          excludeId: venueId,
        });
      }

      const currentProvenance = provenanceOf(existing.fieldProvenance);
      const nextProvenance: Provenance = { ...currentProvenance };
      for (const field of changed) nextProvenance[field] = 'ADMIN';
      if (COORDINATE_FIELDS.some((field) => field in columns)) {
        for (const field of COORDINATE_FIELDS) nextProvenance[field] = 'ADMIN';
      }
      const provenanceChanged = !sameProvenance(nextProvenance, currentProvenance);

      // Only changed columns go in SET (see the lock note at the top of the file). updated_at is set
      // explicitly so an edit that changed only provenance still moves the version the stale check
      // compares.
      await tx
        .update(venues)
        .set({
          ...(columns as Partial<typeof venues.$inferInsert>),
          ...(provenanceChanged ? { fieldProvenance: nextProvenance } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(venues.id, venueId));

      // Events that follow their venue's zone (no stamp, not admin-ranked) are updated in this
      // transaction, after the venue row lock. Dedup writers and other admin venue writes are excluded
      // by the dedup lock, as is an event edit that names venueId. Any other event edit holds only its own
      // event row; the cascade waits for it and re-checks the row, so neither waits on what the other holds.
      let eventTimezonesUpdated: number | undefined;
      if (typeof columns.timezone === 'string') {
        eventTimezonesUpdated = await syncVenueTimezoneToEvents(tx, venueId, columns.timezone);
      }

      await logAdminAction(tx, {
        adminId,
        action: 'update_venue',
        targetType: 'venue',
        targetId: venueId,
        details: {
          changes,
          ...(eventTimezonesUpdated !== undefined ? { eventTimezonesUpdated } : {}),
        },
      });
    });
  } catch (err) {
    // A timestamp zod accepted but Postgres cannot cast (for example 2026-02-30) is a bad request.
    if (['22007', '22008', '22009'].includes(pgErrorCode(err) ?? '')) {
      throw new ValidationError('expectedUpdatedAt is not a valid timestamp', {
        field: 'expectedUpdatedAt',
      });
    }
    throw mapVenueWriteError(err);
  }

  return getAdminVenue(venueId);
}

// --- delete ---

/**
 * Hard delete, only for a venue nothing points at. The dedup lock keeps pipeline inserts out; the
 * FOR UPDATE row lock, taken before the counts, covers inserts that do not hold it (an admin event
 * create, a non-vetted community submission): their FK check needs FOR KEY SHARE on the venue, which
 * waits for this lock and then fails, or has committed in time for the count to see it. Without the
 * lock, events.venue_id ON DELETE SET NULL would silently detach an event from its venue.
 */
export async function deleteAdminVenue(adminId: string, venueId: string): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await acquireDedupLock(tx);

      const [venue] = await tx
        .select({
          id: venues.id,
          name: venues.name,
          slug: venues.slug,
          city: venues.city,
          ticketmasterId: venues.ticketmasterId,
          seatgeekId: venues.seatgeekId,
          primarySource: venues.primarySource,
        })
        .from(venues)
        .where(eq(venues.id, venueId))
        .limit(1)
        .for('update');
      if (!venue) throw new NotFoundError('Venue not found');

      const [eventRefs] = await tx
        .select({ value: count() })
        .from(events)
        .where(eq(events.venueId, venueId));
      const [submissionRefs] = await tx
        .select({ value: count() })
        .from(communitySubmissions)
        .where(eq(communitySubmissions.venueId, venueId));
      const eventCount = eventRefs?.value ?? 0;
      const submissionCount = submissionRefs?.value ?? 0;
      if (eventCount > 0 || submissionCount > 0) {
        const details: VenueReferencedConflictDetails = { eventCount, submissionCount };
        throw new ConflictError('This venue is still referenced', details);
      }

      await tx.delete(venues).where(eq(venues.id, venueId));

      const { id: _id, ...snapshot } = venue;
      await logAdminAction(tx, {
        adminId,
        action: 'delete_venue',
        targetType: 'venue',
        targetId: venueId,
        details: snapshot,
      });
    });
  } catch (err) {
    throw mapVenueWriteError(err);
  }
}
