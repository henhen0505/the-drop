import { z } from 'zod';
import { httpUrl } from '../../utils/http-url';
import { slugParam } from '../../utils/slug';
import { isValidTimeZone } from '../../utils/timezone';
import { expectedUpdatedAt } from './admin-artist.validation';

const text = (max: number) => z.string().trim().min(1).max(max);
const nullable = <T extends z.ZodTypeAny>(schema: T) => schema.nullable().optional();

const state = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{2}$/, 'Use a two-letter state code')
  .transform((value) => value.toUpperCase());
const country = z.string().regex(/^[A-Z]{2}$/, 'Use a two-letter upper-case country code');
const latitude = z.number().min(-90).max(90);
const longitude = z.number().min(-180).max(180);
const timezone = z.string().refine(isValidTimeZone, 'Not an IANA time zone');
const capacity = z.number().int().min(1).max(1_000_000);

// The venue columns an admin can write. ticketmasterId and seatgeekId are deliberately absent, and
// .strict() turns a body that sends them into a 400 instead of silently dropping them.
const fields = {
  name: text(200),
  slug: slugParam,
  address: text(500),
  city: text(100),
  state,
  country,
  postalCode: text(20),
  latitude,
  longitude,
  timezone,
  capacity,
  venueType: text(50),
  imageUrl: httpUrl,
  typicalAgeRestriction: text(20),
  typicalBagPolicy: text(2000),
};

const venueIdParams = z.object({ id: z.string().uuid() });

export const listAdminVenuesSchema = {
  query: z.object({
    q: text(100).optional(),
    city: text(100).optional(),
    state: state.optional(),
    missing: z.enum(['coordinates', 'timezone']).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    cursor: z.string().optional(),
  }),
};

export type ListAdminVenuesQuery = z.infer<typeof listAdminVenuesSchema.query>;

export const getAdminVenueSchema = { params: venueIdParams };
export const deleteAdminVenueSchema = { params: venueIdParams };

export const createAdminVenueSchema = {
  body: z
    .object({
      name: fields.name,
      slug: fields.slug.optional(),
      address: fields.address.optional(),
      city: fields.city,
      state: fields.state.optional(),
      country: fields.country.optional(),
      postalCode: fields.postalCode.optional(),
      latitude: fields.latitude.optional(),
      longitude: fields.longitude.optional(),
      timezone: fields.timezone.optional(),
      capacity: fields.capacity.optional(),
      venueType: fields.venueType.optional(),
      imageUrl: fields.imageUrl.optional(),
      typicalAgeRestriction: fields.typicalAgeRestriction.optional(),
      typicalBagPolicy: fields.typicalBagPolicy.optional(),
      confirmDuplicate: z.boolean().optional(),
    })
    .strict()
    .superRefine((body, ctx) => {
      if ((body.latitude === undefined) !== (body.longitude === undefined)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [body.latitude === undefined ? 'latitude' : 'longitude'],
          message: 'Send latitude and longitude together',
        });
      }
    }),
};

export type CreateAdminVenueInput = z.infer<typeof createAdminVenueSchema.body>;

export const updateAdminVenueSchema = {
  params: venueIdParams,
  body: z
    .object({
      expectedUpdatedAt,
      name: fields.name.optional(),
      slug: fields.slug.optional(),
      address: nullable(fields.address),
      city: fields.city.optional(),
      state: nullable(fields.state),
      country: fields.country.optional(),
      postalCode: nullable(fields.postalCode),
      latitude: nullable(fields.latitude),
      longitude: nullable(fields.longitude),
      timezone: nullable(fields.timezone),
      capacity: nullable(fields.capacity),
      venueType: nullable(fields.venueType),
      imageUrl: nullable(fields.imageUrl),
      typicalAgeRestriction: nullable(fields.typicalAgeRestriction),
      typicalBagPolicy: nullable(fields.typicalBagPolicy),
      confirmDuplicate: z.boolean().optional(),
    })
    .strict()
    .refine((body) => Object.keys(body).some((key) => key !== 'expectedUpdatedAt'), {
      message: 'Send at least one field to change',
    })
    .superRefine((body, ctx) => {
      // One coordinate alone is judged against the stored row by the service. Sending both, they
      // must agree on null.
      if (
        body.latitude !== undefined &&
        body.longitude !== undefined &&
        (body.latitude === null) !== (body.longitude === null)
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [body.latitude === null ? 'latitude' : 'longitude'],
          message: 'Latitude and longitude must both be set or both be cleared',
        });
      }
    }),
};

export type UpdateAdminVenueInput = z.infer<typeof updateAdminVenueSchema.body>;
