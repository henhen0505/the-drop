import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  gte,
  ilike,
  inArray,
  isNotNull,
  isNull,
  ne,
  or,
  sql,
  type SQL,
} from 'drizzle-orm';
import type {
  AdminArtistDetail,
  AdminArtistListItem,
  ArtistReferencedConflictDetails,
  DuplicateConflictDetails,
  LockableArtistField,
  SourceType,
  StaleConflictDetails,
  UniqueFieldConflictDetails,
} from '@the-drop/types';
import { db } from '../../db/client';
import { artistGenres, artists } from '../../db/schema/artists';
import { eventArtists, events } from '../../db/schema/events';
import { genres } from '../../db/schema/genres';
import { userArtistFollows } from '../../db/schema/user-event-states';
import { acquireDedupLock } from '../../dedup/lock';
import type { DbTx } from '../../dedup/types';
import { ConflictError, NotFoundError, ValidationError } from '../../utils/errors';
import { decodeCursor, encodeCursor, parseLimit } from '../../utils/pagination';
import { pgErrorCode } from '../../utils/pg-error';
import { slugify, slugifyWithSuffix } from '../../utils/slug';
import {
  LOCKABLE_ARTIST_FIELDS,
  applyPatchProvenance,
  createProvenance,
  lockedFields,
} from './admin-artist-provenance';
import type {
  CreateAdminArtistInput,
  ListAdminArtistsQuery,
  UpdateAdminArtistInput,
} from './admin-artist.validation';
import { ARTIST_UNIQUE_FIELD_LABELS, mapArtistWriteError } from '../artists/artist-write-errors';
import { logAdminAction } from './audit';

/*
 * Admin artist create, edit and delete (architecture/design-roles-catalog-moderation.md F2.5).
 *
 * Lock order, always: the dedup advisory lock first (create, delete, and an edit whose body names
 * `name` or `slug`), then the artist row. Nothing here updates a users row or locks one harder than
 * the FOR KEY SHARE an audit insert takes, because createSubmission holds users FOR SHARE while it
 * waits on the dedup lock.
 *
 * No writer of `artists` upgrades a row lock it already holds. A transaction that may put `slug`,
 * `spotify_id` or `musicbrainz_id` in SET takes FOR UPDATE in its locked read; otherwise it must not
 * put them in SET in that transaction. (An upgrade can deadlock with a follow insert, which holds
 * FOR KEY SHARE on the artist and then fires a trigger that updates it.)
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_DUPLICATE_MATCHES = 10;

/** Scalar columns an edit can set. Unique ones (slug, spotifyId, musicbrainzId) go in SET only when they change. */
const SCALAR_FIELDS = [
  'name',
  'slug',
  'bio',
  'imageUrl',
  'spotifyId',
  'musicbrainzId',
  'spotifyUrl',
  'soundcloudUrl',
  'appleMusicUrl',
] as const;

function isLockable(field: string): field is LockableArtistField {
  return (LOCKABLE_ARTIST_FIELDS as readonly string[]).includes(field);
}

// The full-text search vector is maintained by a trigger and never returned.
const { searchVector: _searchVector, ...artistColumns } = getTableColumns(artists);

/**
 * updated_at as ISO text at full microsecond precision. A JS Date holds milliseconds, so the value
 * the client echoes back as expectedUpdatedAt has to be built in SQL to keep the last three digits.
 */
const updatedAtMicros = sql<string>`to_char(${artists.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * SQL that is true when the row's updated_at is the version the client loaded. A token we issued has
 * six fractional digits and is compared exactly, so two writes inside one millisecond are still told
 * apart. A token with three or fewer digits (a client that went through a JS Date) is compared at
 * millisecond precision: it never gives a false STALE, but cannot tell two writes in one
 * millisecond apart.
 */
function matchesExpectedUpdatedAt(token: string): SQL<boolean> {
  const fractionDigits = /\.(\d+)/.exec(token)?.[1]?.length ?? 0;
  return fractionDigits > 3
    ? sql<boolean>`${artists.updatedAt} = ${token}::timestamptz`
    : sql<boolean>`date_trunc('milliseconds', ${artists.updatedAt}) = ${token}::timestamptz`;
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

/** A changed unique value to check for clashes; null (clearing the field) cannot clash. */
function nonNullString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

// --- reads ---

interface ArtistCursor {
  name: string;
  id: string;
}

function decodeArtistCursor(cursor: string): ArtistCursor {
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

export interface ListAdminArtistsResult {
  data: AdminArtistListItem[];
  cursor: string | null;
}

export async function listAdminArtists(
  opts: ListAdminArtistsQuery,
): Promise<ListAdminArtistsResult> {
  const limit = parseLimit(opts.limit);
  const cursorData = opts.cursor ? decodeArtistCursor(opts.cursor) : undefined;

  const conditions: SQL[] = [];
  if (opts.q) conditions.push(ilike(artists.name, `%${escapeLike(opts.q)}%`));
  if (opts.confidence) conditions.push(eq(artists.confidence, opts.confidence));
  if (opts.hasSpotify === true) conditions.push(isNotNull(artists.spotifyId));
  if (opts.hasSpotify === false) conditions.push(isNull(artists.spotifyId));
  if (cursorData) {
    conditions.push(
      sql`(${artists.name}, ${artists.id}) > (${cursorData.name}, ${cursorData.id}::uuid)`,
    );
  }

  const rows = await db
    .select({
      id: artists.id,
      name: artists.name,
      slug: artists.slug,
      imageUrl: artists.imageUrl,
      spotifyId: artists.spotifyId,
      primarySource: artists.primarySource,
      confidence: artists.confidence,
      followerCount: artists.followerCount,
      eventCount: sql<number>`(select count(*)::int from ${eventArtists} where ${eventArtists.artistId} = ${artists.id})`,
      fieldProvenance: artists.fieldProvenance,
      createdAt: artists.createdAt,
      updatedAt: updatedAtMicros,
    })
    .from(artists)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(artists.name), asc(artists.id))
    .limit(limit + 1);

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const data = page.map(({ fieldProvenance, createdAt, ...row }): AdminArtistListItem => ({
    ...row,
    lockedFields: lockedFields(provenanceOf(fieldProvenance)),
    createdAt: createdAt.toISOString(),
  }));

  const last = page[page.length - 1];
  const cursor = hasMore && last ? encodeCursor({ name: last.name, id: last.id }) : null;
  return { data, cursor };
}

export async function getAdminArtist(artistId: string): Promise<AdminArtistDetail> {
  const [row] = await db
    .select({ ...artistColumns, updatedAt: updatedAtMicros })
    .from(artists)
    .where(eq(artists.id, artistId))
    .limit(1);
  if (!row) throw new NotFoundError('Artist not found');

  const [genreRows, [eventTotal], [upcoming]] = await Promise.all([
    db
      .select({ id: genres.id, name: genres.name, slug: genres.slug })
      .from(artistGenres)
      .innerJoin(genres, eq(genres.id, artistGenres.genreId))
      .where(eq(artistGenres.artistId, artistId))
      .orderBy(asc(genres.name)),
    db.select({ value: count() }).from(eventArtists).where(eq(eventArtists.artistId, artistId)),
    db
      .select({ value: count() })
      .from(eventArtists)
      .innerJoin(events, eq(events.id, eventArtists.eventId))
      .where(
        and(
          eq(eventArtists.artistId, artistId),
          eq(events.status, 'PUBLISHED'),
          gte(events.startsAt, sql`now()`),
        ),
      ),
  ]);

  const fieldProvenance = provenanceOf(row.fieldProvenance);
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    imageUrl: row.imageUrl,
    bio: row.bio,
    spotifyId: row.spotifyId,
    lastfmId: row.lastfmId,
    musicbrainzId: row.musicbrainzId,
    spotifyUrl: row.spotifyUrl,
    soundcloudUrl: row.soundcloudUrl,
    appleMusicUrl: row.appleMusicUrl,
    genres: genreRows,
    primarySource: row.primarySource,
    confidence: row.confidence,
    fieldProvenance,
    lockedFields: lockedFields(fieldProvenance),
    followerCount: row.followerCount,
    eventCount: eventTotal?.value ?? 0,
    upcomingEventCount: upcoming?.value ?? 0,
    lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt,
  };
}

// --- shared write helpers ---

async function assertGenresExist(tx: DbTx, genreIds: readonly string[] | undefined): Promise<void> {
  if (!genreIds || genreIds.length === 0) return;
  const found = await tx
    .select({ id: genres.id })
    .from(genres)
    .where(inArray(genres.id, [...genreIds]));
  const known = new Set(found.map((row) => row.id));
  const missing = genreIds.filter((id) => !known.has(id));
  if (missing.length > 0) {
    throw new ValidationError('Unknown genre IDs', { field: 'genreIds', missing });
  }
}

/** Throws a 409 naming the first of slug, spotifyId, musicbrainzId that another artist already holds. */
async function assertUniqueValuesFree(
  tx: DbTx,
  wanted: { slug?: string; spotifyId?: string; musicbrainzId?: string },
  excludeId?: string,
): Promise<void> {
  const matches: SQL[] = [];
  if (wanted.slug !== undefined) matches.push(eq(artists.slug, wanted.slug));
  if (wanted.spotifyId !== undefined) matches.push(eq(artists.spotifyId, wanted.spotifyId));
  if (wanted.musicbrainzId !== undefined) {
    matches.push(eq(artists.musicbrainzId, wanted.musicbrainzId));
  }
  if (matches.length === 0) return;

  const holders = await tx
    .select({
      id: artists.id,
      slug: artists.slug,
      spotifyId: artists.spotifyId,
      musicbrainzId: artists.musicbrainzId,
    })
    .from(artists)
    .where(and(or(...matches), excludeId ? ne(artists.id, excludeId) : undefined))
    .limit(3);

  for (const field of ['slug', 'spotifyId', 'musicbrainzId'] as const) {
    const value = wanted[field];
    const holder = value === undefined ? undefined : holders.find((row) => row[field] === value);
    if (holder) {
      const details: UniqueFieldConflictDetails = { field, artistId: holder.id };
      throw new ConflictError(
        `That ${ARTIST_UNIQUE_FIELD_LABELS[field]} is already in use`,
        details,
      );
    }
  }
}

/**
 * Throws a 409 DUPLICATE_NAME when an existing artist would compete for the same incoming names.
 * The dedup artist linker matches `lower(name) = incoming` or `slug = slugify(incoming)`, so a new or
 * renamed artist clashes with another artist that has the same lowercased name or whose stored slug is
 * the new name's slug. An explicit slug edit also captures every incoming name that slugifies to it, so
 * it clashes with another artist whose name slugifies to the new slug. The SQL slugify here ignores
 * diacritics folding, which the JS slugify does; for the slug-edit direction it can miss an accented name.
 */
async function assertNoDuplicateArtist(
  tx: DbTx,
  check: { name?: string; slug?: string; excludeId?: string },
): Promise<void> {
  const clauses: SQL[] = [];
  if (check.name !== undefined) {
    clauses.push(sql`lower(${artists.name}) = ${check.name.toLowerCase()}`);
    let nameSlug: string | undefined;
    try {
      nameSlug = slugify(check.name);
    } catch {
      nameSlug = undefined;
    }
    if (nameSlug !== undefined) clauses.push(eq(artists.slug, nameSlug));
  }
  if (check.slug !== undefined) {
    clauses.push(
      sql`trim(both '-' from regexp_replace(lower(${artists.name}), '[^a-z0-9]+', '-', 'g')) = ${check.slug}`,
    );
  }
  if (clauses.length === 0) return;

  const matches = await tx
    .select({
      id: artists.id,
      name: artists.name,
      slug: artists.slug,
      spotifyId: artists.spotifyId,
    })
    .from(artists)
    .where(and(or(...clauses), check.excludeId ? ne(artists.id, check.excludeId) : undefined))
    .orderBy(asc(artists.name), asc(artists.id))
    .limit(MAX_DUPLICATE_MATCHES);

  if (matches.length > 0) {
    const details: DuplicateConflictDetails = { reason: 'DUPLICATE_NAME', matches };
    throw new ConflictError('Another artist has the same name or slug', details);
  }
}

async function replaceGenres(
  tx: DbTx,
  artistId: string,
  genreIds: readonly string[],
): Promise<void> {
  await tx.delete(artistGenres).where(eq(artistGenres.artistId, artistId));
  if (genreIds.length > 0) {
    await tx.insert(artistGenres).values(genreIds.map((genreId) => ({ artistId, genreId })));
  }
}

async function deriveSlug(tx: DbTx, name: string): Promise<string> {
  let base: string;
  try {
    base = slugify(name);
  } catch {
    // An all-non-Latin name has no ASCII slug.
    return slugifyWithSuffix('artist');
  }
  if (UUID_PATTERN.test(base)) return slugifyWithSuffix(name); // would read as an id in the public lookup
  const [taken] = await tx
    .select({ id: artists.id })
    .from(artists)
    .where(eq(artists.slug, base))
    .limit(1);
  return taken ? slugifyWithSuffix(name) : base;
}

// --- create ---

export async function createAdminArtist(
  adminId: string,
  input: CreateAdminArtistInput,
): Promise<AdminArtistDetail> {
  let artistId: string;
  try {
    artistId = await db.transaction(async (tx) => {
      await acquireDedupLock(tx);
      await assertGenresExist(tx, input.genreIds);
      await assertUniqueValuesFree(tx, {
        slug: input.slug,
        spotifyId: input.spotifyId,
        musicbrainzId: input.musicbrainzId,
      });
      if (input.confirmDuplicateName !== true) {
        await assertNoDuplicateArtist(tx, { name: input.name, slug: input.slug });
      }

      const slug = input.slug ?? (await deriveSlug(tx, input.name));
      const [created] = await tx
        .insert(artists)
        .values({
          name: input.name,
          slug,
          bio: input.bio ?? null,
          imageUrl: input.imageUrl ?? null,
          spotifyId: input.spotifyId ?? null,
          musicbrainzId: input.musicbrainzId ?? null,
          spotifyUrl: input.spotifyUrl ?? null,
          soundcloudUrl: input.soundcloudUrl ?? null,
          appleMusicUrl: input.appleMusicUrl ?? null,
          primarySource: 'ADMIN',
          confidence: 'ADMIN_VERIFIED',
          fieldProvenance: createProvenance(input),
          // Null so the weekly refresh picks a new artist with a Spotify id up first.
          lastVerifiedAt: null,
        })
        .returning({ id: artists.id });
      if (!created) throw new Error('Failed to create artist');

      const genreIds = input.genreIds ?? [];
      if (genreIds.length > 0) await replaceGenres(tx, created.id, genreIds);

      await logAdminAction(tx, {
        adminId,
        action: 'create_artist',
        targetType: 'artist',
        targetId: created.id,
        details: {
          name: input.name,
          slug,
          bio: input.bio ?? null,
          imageUrl: input.imageUrl ?? null,
          spotifyId: input.spotifyId ?? null,
          musicbrainzId: input.musicbrainzId ?? null,
          spotifyUrl: input.spotifyUrl ?? null,
          soundcloudUrl: input.soundcloudUrl ?? null,
          appleMusicUrl: input.appleMusicUrl ?? null,
          genreIds,
        },
      });
      return created.id;
    });
  } catch (err) {
    throw mapArtistWriteError(err);
  }

  return getAdminArtist(artistId);
}

// --- update ---

export async function updateAdminArtist(
  adminId: string,
  artistId: string,
  input: UpdateAdminArtistInput,
): Promise<AdminArtistDetail> {
  // An edit that names neither takes only the row lock, so it never queues behind the pipeline.
  const takesDedupLock = input.name !== undefined || input.slug !== undefined;
  // The body decides the row lock up front, because the UPDATE cannot be allowed to upgrade it later.
  // A body that names a unique column may put it in SET, which needs FOR UPDATE strength; any other
  // body must leave them out of SET and keeps FOR NO KEY UPDATE, so pipeline FK inserts get through.
  const namesUniqueField =
    input.slug !== undefined || input.spotifyId !== undefined || input.musicbrainzId !== undefined;

  try {
    await db.transaction(async (tx) => {
      if (takesDedupLock) await acquireDedupLock(tx);

      // The lock makes the stale check and the write one step: a refresh cannot commit between them.
      // FOR NO KEY UPDATE conflicts with a refresh and another edit, but not with the FOR KEY SHARE
      // that pipeline inserts into event_artists take. FOR UPDATE is taken here, not later, when the
      // body names a unique column.
      const [existing] = await tx
        .select({
          ...artistColumns,
          updatedAt: updatedAtMicros,
          matchesExpected: matchesExpectedUpdatedAt(input.expectedUpdatedAt),
        })
        .from(artists)
        .where(eq(artists.id, artistId))
        .limit(1)
        .for(namesUniqueField ? 'update' : 'no key update');
      if (!existing) throw new NotFoundError('Artist not found');
      if (!existing.matchesExpected) {
        const details: StaleConflictDetails = { reason: 'STALE', updatedAt: existing.updatedAt };
        throw new ConflictError('This artist changed since you opened it', details);
      }

      await assertGenresExist(tx, input.genreIds);

      const columns: Record<string, unknown> = {};
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      const changed: LockableArtistField[] = [];
      for (const field of SCALAR_FIELDS) {
        const next = input[field];
        if (next === undefined || next === existing[field]) continue;
        columns[field] = next;
        changes[field] = { from: existing[field], to: next };
        if (isLockable(field)) changed.push(field);
      }

      let genresChanged = false;
      let currentGenreIds: string[] = [];
      if (input.genreIds !== undefined) {
        const rows = await tx
          .select({ genreId: artistGenres.genreId })
          .from(artistGenres)
          .where(eq(artistGenres.artistId, artistId));
        currentGenreIds = rows.map((row) => row.genreId).sort();
        const current = new Set(currentGenreIds);
        genresChanged =
          current.size !== input.genreIds.length || input.genreIds.some((id) => !current.has(id));
        if (genresChanged) {
          changed.push('genres');
          changes.genres = { from: currentGenreIds, to: [...input.genreIds].sort() };
        }
      }

      const currentProvenance = provenanceOf(existing.fieldProvenance);
      const unlocked = (input.unlockFields ?? []).filter(
        (field) => currentProvenance[field] === 'ADMIN',
      );

      if (Object.keys(columns).length === 0 && !genresChanged && unlocked.length === 0) {
        return;
      }

      const uniqueChanges = {
        slug: nonNullString(columns.slug),
        spotifyId: nonNullString(columns.spotifyId),
        musicbrainzId: nonNullString(columns.musicbrainzId),
      };
      await assertUniqueValuesFree(tx, uniqueChanges, artistId);
      const nameChanged = nonNullString(columns.name);
      if (
        input.confirmDuplicateName !== true &&
        (nameChanged !== undefined || uniqueChanges.slug !== undefined)
      ) {
        await assertNoDuplicateArtist(tx, {
          name: nameChanged,
          slug: uniqueChanges.slug,
          excludeId: artistId,
        });
      }

      const nextProvenance = applyPatchProvenance(currentProvenance, changed, unlocked);
      const provenanceChanged = !sameProvenance(nextProvenance, currentProvenance);

      // Only changed columns go in SET. Naming slug, spotify_id or musicbrainz_id needs a
      // FOR UPDATE-strength row lock (artists has row triggers) even when the value is unchanged;
      // the read above took it exactly when the body names one, so SET never upgrades the lock.
      // updated_at is set explicitly so an edit that changed only genres or an unlock still moves
      // the version the stale check compares.
      await tx
        .update(artists)
        .set({
          ...(columns as Partial<typeof artists.$inferInsert>),
          ...(provenanceChanged ? { fieldProvenance: nextProvenance } : {}),
          updatedAt: sql`now()`,
        })
        .where(eq(artists.id, artistId));

      if (genresChanged) await replaceGenres(tx, artistId, input.genreIds!);

      await logAdminAction(tx, {
        adminId,
        action: 'update_artist',
        targetType: 'artist',
        targetId: artistId,
        details: {
          changes,
          ...(unlocked.length > 0 ? { unlocked } : {}),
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
    throw mapArtistWriteError(err);
  }

  return getAdminArtist(artistId);
}

// --- delete ---

/**
 * Hard delete, only for an artist nothing points at. The dedup lock keeps pipeline inserts out; the
 * FOR UPDATE row lock, taken before the counts, covers inserts that do not hold it (an admin event
 * edit's lineup insert): their FK check needs FOR KEY SHARE on the artist, which waits for this lock
 * and then fails, or has committed in time for the count to see it. Without the lock the cascade
 * would silently strip the artist from a lineup.
 */
export async function deleteAdminArtist(adminId: string, artistId: string): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await acquireDedupLock(tx);

      const [artist] = await tx
        .select({
          id: artists.id,
          name: artists.name,
          slug: artists.slug,
          spotifyId: artists.spotifyId,
          musicbrainzId: artists.musicbrainzId,
          primarySource: artists.primarySource,
        })
        .from(artists)
        .where(eq(artists.id, artistId))
        .limit(1)
        .for('update');
      if (!artist) throw new NotFoundError('Artist not found');

      const [eventRefs] = await tx
        .select({ value: count() })
        .from(eventArtists)
        .where(eq(eventArtists.artistId, artistId));
      const [followRefs] = await tx
        .select({ value: count() })
        .from(userArtistFollows)
        .where(eq(userArtistFollows.artistId, artistId));
      const eventCount = eventRefs?.value ?? 0;
      const followerCount = followRefs?.value ?? 0;
      if (eventCount > 0 || followerCount > 0) {
        const details: ArtistReferencedConflictDetails = { eventCount, followerCount };
        throw new ConflictError('This artist is still referenced', details);
      }

      await tx.delete(artists).where(eq(artists.id, artistId));

      const { id: _id, ...snapshot } = artist;
      await logAdminAction(tx, {
        adminId,
        action: 'delete_artist',
        targetType: 'artist',
        targetId: artistId,
        details: snapshot,
      });
    });
  } catch (err) {
    throw mapArtistWriteError(err);
  }
}
