import type { LockableArtistField, SourceType } from '@the-drop/types';
import { ARTIST_PROVENANCE_KEYS, type ArtistProvenanceKey } from '../artists/artist-provenance';

/*
 * Pure provenance rules for the admin artist editor (architecture/design-roles-catalog-moderation.md
 * F2.5). Ownership is per field: only a key that is exactly 'ADMIN' locks a field against a refresh.
 */

type LookupOnlyKey = 'lastfmId' | 'spotifyId';
type EditorOnlyField = 'soundcloudUrl' | 'appleMusicUrl';
type DerivedLockable = Exclude<ArtistProvenanceKey, LookupOnlyKey> | EditorOnlyField;

// Compile-time check that the derived list and the shared LockableArtistField type name the same
// fields: renaming a refresh key, or editing either list alone, stops compiling here.
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const lockableMatchesType: Same<DerivedLockable, LockableArtistField> = true;
void lockableMatchesType;

const isRefreshLockable = (
  key: ArtistProvenanceKey,
): key is Exclude<ArtistProvenanceKey, LookupOnlyKey> => key !== 'lastfmId' && key !== 'spotifyId';

/**
 * Fields an admin can own. The refresh key list is the source for the fields refresh writes, so a
 * typo can't silently fail to lock one; it is not usable as is because it includes the lookup ids
 * and omits the two link fields refresh never touches.
 */
export const LOCKABLE_ARTIST_FIELDS: readonly LockableArtistField[] = [
  ...ARTIST_PROVENANCE_KEYS.filter(isRefreshLockable),
  'soundcloudUrl',
  'appleMusicUrl',
];

export interface CreateProvenanceInput {
  name: string;
  bio?: string;
  imageUrl?: string;
  spotifyId?: string;
  spotifyUrl?: string;
  soundcloudUrl?: string;
  appleMusicUrl?: string;
  musicbrainzId?: string;
  genreIds?: readonly string[];
}

type Provenance = Record<string, SourceType>;

/**
 * Create stamps ADMIN on every lockable field present in the body: name always, genres when the list
 * is non-empty. spotifyId is a lookup key, not lockable, and is never stamped. Fields the body left
 * out get no key, so a later refresh fills them.
 */
export function createProvenance(input: CreateProvenanceInput): Provenance {
  const fp: Provenance = { name: 'ADMIN' };
  const present: Record<Exclude<LockableArtistField, 'name' | 'genres'>, unknown> = {
    bio: input.bio,
    imageUrl: input.imageUrl,
    spotifyUrl: input.spotifyUrl,
    soundcloudUrl: input.soundcloudUrl,
    appleMusicUrl: input.appleMusicUrl,
    musicbrainzId: input.musicbrainzId,
  };
  for (const [field, value] of Object.entries(present)) {
    if (value !== undefined && value !== null) fp[field] = 'ADMIN';
  }
  if (input.genreIds !== undefined && input.genreIds.length > 0) fp.genres = 'ADMIN';
  return fp;
}

/**
 * Returns a new provenance map: unlocked fields lose their key if it is 'ADMIN' (a source-owned key
 * is not the admin's to remove), then every changed field is stamped 'ADMIN'. Keys for other fields
 * are untouched.
 */
export function applyPatchProvenance(
  fp: Readonly<Provenance>,
  changed: readonly LockableArtistField[],
  unlock: readonly LockableArtistField[],
): Provenance {
  const next: Provenance = { ...fp };
  for (const field of unlock) {
    if (next[field] === 'ADMIN') delete next[field];
  }
  for (const field of changed) next[field] = 'ADMIN';
  return next;
}

/**
 * The fields an admin owns. Reads only explicit 'ADMIN' keys on lockable fields, never
 * primarySource or confidence, matching what a refresh actually skips.
 */
export function lockedFields(fp: Readonly<Record<string, unknown>>): LockableArtistField[] {
  return LOCKABLE_ARTIST_FIELDS.filter((field) => fp[field] === 'ADMIN');
}
