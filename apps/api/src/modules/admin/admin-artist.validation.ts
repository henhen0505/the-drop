import { z } from 'zod';
import { CONFIDENCE_LEVELS, type LockableArtistField } from '@the-drop/types';
import { httpUrl } from '../../utils/http-url';
import { slugParam } from '../../utils/slug';
import { LOCKABLE_ARTIST_FIELDS } from './admin-artist-provenance';

const SPOTIFY_ID = /^[0-9A-Za-z]{22}$/;
// Postgres rounds a 7th fractional digit, which could make a stale token look current.
const MAX_FRACTION_DIGITS = 6;

const text = (max: number) => z.string().trim().min(1).max(max);
const spotifyId = z.string().regex(SPOTIFY_ID, 'Spotify IDs are 22 letters and digits');
// Stored lower-case by Postgres; normalize so an upper-case paste compares equal to the stored value.
const musicbrainzId = z
  .string()
  .uuid()
  .transform((value) => value.toLowerCase());
const idList = (max: number) =>
  z
    .array(z.string().uuid())
    .max(max)
    .transform((ids) => [...new Set(ids)]);
const nullable = <T extends z.ZodTypeAny>(schema: T) => schema.nullable().optional();

/** Postgres rejects year 0 and offsets beyond 14:00 that zod's datetime check lets through. */
function isCastableTimestamp(value: string): boolean {
  const year = Number(value.slice(0, 4));
  if (year < 1 || year > 9999) return false;
  const offset = /([+-])(\d{2}):(\d{2})$/.exec(value);
  if (!offset) return true; // 'Z'
  const minutes = Number(offset[2]) * 60 + Number(offset[3]);
  return minutes <= 14 * 60;
}

/**
 * The updatedAt of the snapshot the admin edited, kept as text: the service compares it with the
 * row's microsecond timestamp in SQL, which a JS Date cannot represent.
 */
export const expectedUpdatedAt = z
  .string()
  .datetime({ offset: true })
  .refine(
    (value) => (/\.(\d+)/.exec(value)?.[1]?.length ?? 0) <= MAX_FRACTION_DIGITS,
    `At most ${MAX_FRACTION_DIGITS} fractional digits`,
  )
  .refine(isCastableTimestamp, 'Year must be 0001-9999 and the offset within 14:00');

const lockableField = z.custom<LockableArtistField>(
  (value) =>
    typeof value === 'string' && (LOCKABLE_ARTIST_FIELDS as readonly string[]).includes(value),
  'Not a lockable artist field',
);

const artistIdParams = z.object({ id: z.string().uuid() });

export const listAdminArtistsSchema = {
  query: z.object({
    q: text(100).optional(),
    confidence: z.enum(CONFIDENCE_LEVELS).optional(),
    // Not z.coerce.boolean(): Boolean("false") is true, which would silently invert the filter.
    hasSpotify: z
      .enum(['true', 'false'])
      .transform((v) => v === 'true')
      .optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().optional(),
  }),
};

export type ListAdminArtistsQuery = z.infer<typeof listAdminArtistsSchema.query>;

export const getAdminArtistSchema = { params: artistIdParams };
export const deleteAdminArtistSchema = { params: artistIdParams };

export const createAdminArtistSchema = {
  body: z.object({
    name: text(200),
    slug: slugParam.optional(),
    bio: text(10000).optional(),
    imageUrl: httpUrl.optional(),
    spotifyId: spotifyId.optional(),
    musicbrainzId: musicbrainzId.optional(),
    spotifyUrl: httpUrl.optional(),
    soundcloudUrl: httpUrl.optional(),
    appleMusicUrl: httpUrl.optional(),
    genreIds: idList(20).optional(),
    confirmDuplicateName: z.boolean().optional(),
  }),
};

export type CreateAdminArtistInput = z.infer<typeof createAdminArtistSchema.body>;

// The body key that sets each lockable field's value, for the "set and unlocked" check.
const BODY_KEY_OF_FIELD: Record<string, string> = { genres: 'genreIds' };

export const updateAdminArtistSchema = {
  params: artistIdParams,
  body: z
    .object({
      expectedUpdatedAt,
      name: text(200).optional(),
      slug: slugParam.optional(),
      bio: nullable(text(10000)),
      imageUrl: nullable(httpUrl),
      spotifyId: nullable(spotifyId),
      musicbrainzId: nullable(musicbrainzId),
      spotifyUrl: nullable(httpUrl),
      soundcloudUrl: nullable(httpUrl),
      appleMusicUrl: nullable(httpUrl),
      genreIds: idList(20).optional(),
      unlockFields: z
        .array(lockableField)
        .max(LOCKABLE_ARTIST_FIELDS.length)
        .transform((fields) => [...new Set(fields)])
        .optional(),
      confirmDuplicateName: z.boolean().optional(),
    })
    .refine((body) => Object.keys(body).some((key) => key !== 'expectedUpdatedAt'), {
      message: 'Send at least one field to change',
    })
    .superRefine((body, ctx) => {
      const record = body as Record<string, unknown>;
      for (const field of body.unlockFields ?? []) {
        if (record[BODY_KEY_OF_FIELD[field] ?? field] !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['unlockFields'],
            message: `${field} cannot be both set and handed back to sync`,
          });
        }
      }
    }),
};

export type UpdateAdminArtistInput = z.infer<typeof updateAdminArtistSchema.body>;
