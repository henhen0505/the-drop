import { eq } from 'drizzle-orm';
import type { SourceType } from '@the-drop/types';
import { db } from '../../db/client';
import { artists } from '../../db/schema/artists';
import {
  searchArtists as spotifySearch,
  getArtist as spotifyGet,
  isSpotifyConfigured,
} from '../../integrations/spotify';
import { getArtistInfo, isLastfmConfigured } from '../../integrations/lastfm';
import { lookupBySpotifyId } from '../../integrations/musicbrainz';
import type { SpotifyArtistResult } from '../../integrations/spotify';
import type { LastfmArtistResult } from '../../integrations/lastfm';
import type { MusicBrainzArtistResult } from '../../integrations/musicbrainz';
import { slugify, slugifyWithSuffix } from '../../utils/slug';
import { NotImplementedError } from '../../utils/errors';
import { logger } from '../../utils/logger';
import { matchGenres, linkArtistGenres, replaceArtistGenres } from './genre-linker';
import { planArtistRefresh } from './artist-provenance';
import type { ExistingArtistForRefresh } from './artist-provenance';

type FieldProvenance = Record<string, SourceType>;

export interface MergedArtistData {
  name: string;
  imageUrl: string | null;
  bio: string | null;
  spotifyId: string | null;
  lastfmId: string | null;
  musicbrainzId: string | null;
  spotifyUrl: string | null;
  primarySource: SourceType;
  confidence: 'UNVERIFIED' | 'TRUSTED_SOURCE';
  fieldProvenance: FieldProvenance;
  externalTags: string[];
}

export function mergeSourceData(
  spotify: SpotifyArtistResult | null,
  lastfm: LastfmArtistResult | null,
  musicbrainz: MusicBrainzArtistResult | null,
): MergedArtistData {
  const provenance: FieldProvenance = {};
  const externalTags: string[] = [];

  let name = '';
  let imageUrl: string | null = null;
  let bio: string | null = null;
  let spotifyId: string | null = null;
  let lastfmId: string | null = null;
  let musicbrainzId: string | null = null;
  let spotifyUrl: string | null = null;
  let primarySource: SourceType = 'ADMIN';
  let confidence: 'UNVERIFIED' | 'TRUSTED_SOURCE' = 'UNVERIFIED';

  // MusicBrainz (lowest priority — set first, overwritten by higher)
  if (musicbrainz) {
    name = musicbrainz.name;
    provenance.name = 'MUSICBRAINZ';
    musicbrainzId = musicbrainz.mbid;
    provenance.musicbrainzId = 'MUSICBRAINZ';
    primarySource = 'MUSICBRAINZ';
  }

  // Last.fm (mid priority)
  if (lastfm) {
    name = lastfm.name;
    provenance.name = 'LASTFM';
    if (lastfm.bio) {
      bio = lastfm.bio;
      provenance.bio = 'LASTFM';
    }
    if (lastfm.mbid && !musicbrainzId) {
      musicbrainzId = lastfm.mbid;
      provenance.musicbrainzId = 'LASTFM';
    }
    lastfmId = lastfm.name;
    provenance.lastfmId = 'LASTFM';
    externalTags.push(...lastfm.tags);
    primarySource = 'LASTFM';
  }

  // Spotify (highest priority — overwrites shared fields)
  if (spotify) {
    name = spotify.name;
    provenance.name = 'SPOTIFY';
    imageUrl = spotify.imageUrl;
    provenance.imageUrl = 'SPOTIFY';
    spotifyId = spotify.spotifyId;
    provenance.spotifyId = 'SPOTIFY';
    spotifyUrl = spotify.spotifyUrl;
    provenance.spotifyUrl = 'SPOTIFY';
    externalTags.push(...spotify.genres);
    primarySource = 'SPOTIFY';
    confidence = 'TRUSTED_SOURCE';
  }

  return {
    name,
    imageUrl,
    bio,
    spotifyId,
    lastfmId,
    musicbrainzId,
    spotifyUrl,
    primarySource,
    confidence,
    fieldProvenance: provenance,
    externalTags,
  };
}

async function generateUniqueSlug(name: string): Promise<string> {
  const baseSlug = slugify(name);
  const [existing] = await db
    .select({ id: artists.id })
    .from(artists)
    .where(eq(artists.slug, baseSlug))
    .limit(1);
  if (!existing) return baseSlug;
  return slugifyWithSuffix(name);
}

export interface IngestResult {
  artistId: string;
  name: string;
  slug: string;
  isNew: boolean;
  sources: SourceType[];
  genresLinked: number;
  /** Fields a refresh left alone because an admin owns them. Update path only. */
  skippedLocked?: string[];
  /** Fail-soft fields (Last.fm / MusicBrainz) kept because the source returned null. Update path only. */
  nullsPreserved?: string[];
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Applies a refresh to an existing artist under a row lock. FOR NO KEY UPDATE serializes with an admin
 * edit (same lock) but not with the FOR KEY SHARE that pipeline inserts into event_artists take, and it
 * never takes the dedup advisory lock. Exported so the real-DB lane can drive it with fixed data.
 */
export async function refreshExistingArtist(
  tx: Tx,
  spotifyId: string,
  merged: MergedArtistData,
  genreIds: string[],
  sources: SourceType[],
): Promise<IngestResult> {
  const [row] = await tx
    .select()
    .from(artists)
    .where(eq(artists.spotifyId, spotifyId))
    .limit(1)
    .for('no key update');
  if (!row) throw new Error(`Artist with spotifyId ${spotifyId} vanished before refresh`);

  const existing: ExistingArtistForRefresh = {
    name: row.name,
    bio: row.bio,
    imageUrl: row.imageUrl,
    spotifyUrl: row.spotifyUrl,
    musicbrainzId: row.musicbrainzId,
    lastfmId: row.lastfmId,
    primarySource: row.primarySource,
    confidence: row.confidence,
    fieldProvenance: (row.fieldProvenance ?? {}) as FieldProvenance,
  };
  // A refresh never writes spotify_id (the row was found by it, and naming it in SET would escalate
  // the row lock). Warn if the API echoed a different id.
  if (merged.spotifyId !== spotifyId) {
    logger.warn(
      { lookupSpotifyId: spotifyId, mergedSpotifyId: merged.spotifyId },
      'Spotify refresh returned a different id than the lookup key; not writing it',
    );
  }
  const plan = planArtistRefresh(existing, merged, genreIds, {
    preserveOnNull: true,
  });

  const now = new Date();
  await tx
    .update(artists)
    .set({
      ...plan.columns,
      fieldProvenance: plan.fieldProvenance,
      lastVerifiedAt: now,
      updatedAt: now,
    })
    .where(eq(artists.id, row.id));

  if (plan.replaceGenres) await replaceArtistGenres(tx, row.id, genreIds);

  return {
    artistId: row.id,
    name: plan.columns.name ?? row.name,
    slug: row.slug,
    isNew: false,
    sources,
    genresLinked: plan.replaceGenres ? genreIds.length : 0,
    skippedLocked: plan.skippedLocked,
    nullsPreserved: plan.preservedNull,
  };
}

export async function ingestBySpotifyId(spotifyId: string): Promise<IngestResult> {
  if (!isSpotifyConfigured()) {
    throw new NotImplementedError('Spotify is not configured');
  }

  const [existing] = await db
    .select({ id: artists.id })
    .from(artists)
    .where(eq(artists.spotifyId, spotifyId))
    .limit(1);

  const spotifyData = await spotifyGet(spotifyId);

  let lastfmData: LastfmArtistResult | null = null;
  if (isLastfmConfigured()) {
    lastfmData = await getArtistInfo(spotifyData.name);
  }

  const mbData = await lookupBySpotifyId(spotifyId);

  const merged = mergeSourceData(spotifyData, lastfmData, mbData);
  const sources: SourceType[] = ['SPOTIFY'];
  if (lastfmData) sources.push('LASTFM');
  if (mbData) sources.push('MUSICBRAINZ');

  const genreIds = await matchGenres(merged.externalTags);

  if (existing) {
    return db.transaction((tx) => refreshExistingArtist(tx, spotifyId, merged, genreIds, sources));
  }

  const slug = await generateUniqueSlug(merged.name);
  const [created] = await db
    .insert(artists)
    .values({
      name: merged.name,
      slug,
      imageUrl: merged.imageUrl,
      bio: merged.bio,
      spotifyId: merged.spotifyId,
      lastfmId: merged.lastfmId,
      musicbrainzId: merged.musicbrainzId,
      spotifyUrl: merged.spotifyUrl,
      primarySource: merged.primarySource,
      confidence: merged.confidence,
      fieldProvenance: merged.fieldProvenance,
      lastVerifiedAt: new Date(),
    })
    .returning();

  if (!created) throw new Error('Failed to create artist');

  await linkArtistGenres(created.id, genreIds);

  return {
    artistId: created.id,
    name: merged.name,
    slug,
    isNew: true,
    sources,
    genresLinked: genreIds.length,
  };
}

export async function searchAndIngest(query: string, limit = 5): Promise<IngestResult[]> {
  if (!isSpotifyConfigured()) {
    throw new NotImplementedError('Spotify is not configured');
  }

  const spotifyResults = await spotifySearch(query, limit);
  if (spotifyResults.length === 0) return [];

  const results: IngestResult[] = [];
  for (const result of spotifyResults) {
    const ingested = await ingestBySpotifyId(result.spotifyId);
    results.push(ingested);
  }

  return results;
}
