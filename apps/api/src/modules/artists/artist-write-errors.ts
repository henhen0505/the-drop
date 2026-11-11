import { ConflictError } from '../../utils/errors';
import { isDeadlockDetected, isUniqueViolation, pgErrorConstraint } from '../../utils/pg-error';

export type ArtistUniqueField = 'slug' | 'spotifyId' | 'musicbrainzId';

// Drizzle's default constraint names for the three unique artist columns.
export const ARTIST_UNIQUE_CONSTRAINT_FIELDS: Record<string, ArtistUniqueField> = {
  artists_slug_unique: 'slug',
  artists_spotify_id_unique: 'spotifyId',
  artists_musicbrainz_id_unique: 'musicbrainzId',
};

export const ARTIST_UNIQUE_FIELD_LABELS: Record<ArtistUniqueField, string> = {
  slug: 'slug',
  spotifyId: 'Spotify ID',
  musicbrainzId: 'MusicBrainz ID',
};

/**
 * Explains a database error from an artists write. A 40P01 has already rolled the transaction back, so
 * call this outside it. Only a unique violation on one of the three artist unique constraints is ours
 * to explain; anything else is returned unchanged for the caller to rethrow.
 */
export function mapArtistWriteError(err: unknown): unknown {
  if (isDeadlockDetected(err)) {
    return new ConflictError('Another change to the catalog is in progress; retry');
  }
  if (isUniqueViolation(err)) {
    const field = ARTIST_UNIQUE_CONSTRAINT_FIELDS[pgErrorConstraint(err) ?? ''];
    if (field) {
      return new ConflictError(`That ${ARTIST_UNIQUE_FIELD_LABELS[field]} is already in use`, {
        field,
      });
    }
  }
  return err;
}
