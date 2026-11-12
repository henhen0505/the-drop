import type { LockableArtistField } from '@the-drop/types';

// A local runtime list: @the-drop/types is a CommonJS build and a runtime import from it breaks
// `vite build`. `satisfies Record<...>` makes the compiler fail here if the union gains or loses a field.
export const LOCKABLE_FIELD_LABELS = {
  name: 'Name',
  bio: 'Bio',
  imageUrl: 'Image URL',
  spotifyUrl: 'Spotify URL',
  soundcloudUrl: 'SoundCloud URL',
  appleMusicUrl: 'Apple Music URL',
  musicbrainzId: 'MusicBrainz ID',
  genres: 'Genres',
} satisfies Record<LockableArtistField, string>;

/** Display label for a field name the API returned (e.g. in `skippedLocked`), falling back to the raw name. */
export function lockableFieldLabel(field: string): string {
  return (LOCKABLE_FIELD_LABELS as Record<string, string>)[field] ?? field;
}
