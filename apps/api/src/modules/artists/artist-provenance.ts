import { CONFIDENCE_LEVELS } from '@the-drop/types';
import type { ConfidenceLevel, SourceType } from '@the-drop/types';
import type { MergedArtistData } from './ingestion.service';

/*
 * Pure planning for an artist refresh (architecture/design-roles-catalog-moderation.md F2.5). Decides
 * which columns a refresh may write given the artist's field provenance, so ingestion never
 * overwrites an admin-owned field.
 */

/**
 * Provenance keys the refresh path and the admin artist editor share. Not every provenance key:
 * fields ingestion never writes (soundcloudUrl, appleMusicUrl) are left to the editor. The editor
 * should import this so a typo can't silently skip a lock.
 */
export const ARTIST_PROVENANCE_KEYS = [
  'name',
  'imageUrl',
  'bio',
  'spotifyUrl',
  'musicbrainzId',
  'lastfmId',
  'spotifyId',
  'genres',
] as const;
export type ArtistProvenanceKey = (typeof ARTIST_PROVENANCE_KEYS)[number];

/** Fields a refresh can write, other than the lookup key spotifyId and the genre links. */
const WRITTEN_FIELDS = [
  'name',
  'imageUrl',
  'bio',
  'spotifyUrl',
  'musicbrainzId',
  'lastfmId',
] as const satisfies readonly ArtistProvenanceKey[];
type WrittenField = (typeof WRITTEN_FIELDS)[number];

/** Written fields backed by a unique constraint (artists_musicbrainz_id_unique). */
const UNIQUE_WRITTEN_FIELDS: ReadonlySet<WrittenField> = new Set<WrittenField>(['musicbrainzId']);

/**
 * Fields whose source returns null on failure instead of throwing (Last.fm and MusicBrainz adapters).
 * A null here may only mean "the lookup failed", so it must not erase stored data. Spotify throws on
 * error, so a null from a Spotify-owned field is real data and is written.
 */
export const FAIL_SOFT_FIELDS = ['bio', 'lastfmId', 'musicbrainzId'] as const;

export interface ExistingArtistForRefresh {
  name: string;
  bio: string | null;
  imageUrl: string | null;
  spotifyUrl: string | null;
  musicbrainzId: string | null;
  lastfmId: string | null;
  primarySource: SourceType;
  confidence: ConfidenceLevel;
  fieldProvenance: Record<string, SourceType>;
}

export interface ArtistRefreshColumns {
  name?: string;
  imageUrl?: string | null;
  bio?: string | null;
  spotifyUrl?: string | null;
  musicbrainzId?: string | null;
  lastfmId?: string | null;
  primarySource: SourceType;
  confidence: ConfidenceLevel;
}

export interface ArtistRefreshPlan {
  columns: ArtistRefreshColumns;
  fieldProvenance: Record<string, SourceType>;
  replaceGenres: boolean;
  skippedLocked: string[];
  preservedNull: string[];
}

// Same ordering and tie rule as higherConfidence in dedup/merge-rules.ts, which does not export it.
function higherConfidence(a: ConfidenceLevel, b: ConfidenceLevel): ConfidenceLevel {
  return CONFIDENCE_LEVELS.indexOf(a) >= CONFIDENCE_LEVELS.indexOf(b) ? a : b;
}

function isFailSoft(field: WrittenField): boolean {
  return (FAIL_SOFT_FIELDS as readonly string[]).includes(field);
}

export function planArtistRefresh(
  existing: ExistingArtistForRefresh,
  merged: MergedArtistData,
  genreIds: readonly string[],
  opts: { preserveOnNull: boolean },
): ArtistRefreshPlan {
  const provenance: Record<string, SourceType> = { ...existing.fieldProvenance };
  const columns: ArtistRefreshColumns = {
    primarySource: existing.primarySource === 'ADMIN' ? 'ADMIN' : merged.primarySource,
    confidence: higherConfidence(existing.confidence, merged.confidence),
  };
  const skippedLocked: string[] = [];
  const preservedNull: string[] = [];
  const out = columns as unknown as Record<string, unknown>;

  for (const field of WRITTEN_FIELDS) {
    if (existing.fieldProvenance[field] === 'ADMIN') {
      skippedLocked.push(field);
      continue;
    }
    if (
      isFailSoft(field) &&
      merged[field] == null &&
      existing[field as keyof ExistingArtistForRefresh] != null &&
      opts.preserveOnNull
    ) {
      preservedNull.push(field);
      continue;
    }
    // Postgres picks the tuple lock mode from the columns NAMED in SET, not from changed values, once
    // the table has BEFORE UPDATE row triggers (artists does). Naming a unique column escalates the
    // row lock to FOR UPDATE and would block pipeline FK inserts (FOR KEY SHARE) until commit. So a
    // unique column goes in SET only when its value really changes. Do not simplify this away.
    // spotify_id is never written (the row was found by it); slug is not written by refresh.
    if (UNIQUE_WRITTEN_FIELDS.has(field) && merged[field] === existing[field]) {
      // unchanged: leave out of SET, but still fall through to the provenance update below
    } else {
      out[field] = merged[field];
    }
    const source = merged.fieldProvenance[field];
    if (source !== undefined) provenance[field] = source;
    else if (merged[field] == null) delete provenance[field];
    // A non-null value with no source key keeps whatever key was there.
  }

  // spotify_id is never written, but its provenance key is (JSONB, so no lock escalation): stamp it only
  // when the artist has none, so an existing key (ADMIN or otherwise) is left alone.
  if (existing.fieldProvenance.spotifyId === undefined) {
    const source = merged.fieldProvenance.spotifyId;
    if (source !== undefined) provenance.spotifyId = source;
  }

  return {
    columns,
    fieldProvenance: provenance,
    replaceGenres:
      existing.fieldProvenance['genres' satisfies ArtistProvenanceKey] !== 'ADMIN' &&
      genreIds.length > 0,
    skippedLocked,
    preservedNull,
  };
}
