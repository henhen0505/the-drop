import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { isNotNull, sql } from 'drizzle-orm';
import { userRoleEnum } from './enums';

export const users = pgTable(
  'users',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    email: text('email').notNull().unique(),
    passwordHash: text('password_hash'), // NULL for OAuth-only accounts
    displayName: text('display_name').notNull(),
    avatarUrl: text('avatar_url'),
    role: userRoleEnum('role').notNull().default('USER'),
    preferredCity: text('preferred_city'),
    preferredState: text('preferred_state'),
    // Resolved from preferredCity/preferredState via the static us-city-centroids
    // dataset; null when unset or unresolvable. Internal to the recommendation
    // engine, not part of the public profile contract.
    preferredLatitude: doublePrecision('preferred_latitude'),
    preferredLongitude: doublePrecision('preferred_longitude'),
    travelRadiusKm: integer('travel_radius_km').default(80), // Default ~50 miles
    priceMinCents: integer('price_min'), // Cents, nullable = no preference
    priceMaxCents: integer('price_max'), // Cents, nullable = no preference
    googleId: text('google_id').unique(), // Google OAuth subject ID
    emailVerified: boolean('email_verified').notNull().default(false),
    // Set when an admin changes the role through the app; NULL = never changed that way.
    roleChangedAt: timestamp('role_changed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // COLLATE "C" pins lower() and the character class to ASCII, so the constraint doesn't depend on the
    // database locale. Printable ASCII only: no padding, no inner space, nothing outside the email regex.
    check(
      'users_email_normalized',
      sql`${table.email} = lower(${table.email} COLLATE "C") AND ${table.email} COLLATE "C" ~ '^[!-~]+$'`,
    ),
    index('idx_users_email').on(table.email),
    index('idx_users_google_id').on(table.googleId).where(isNotNull(table.googleId)),
    index('idx_users_role').on(table.role),
    index('idx_users_role_changed_at')
      .on(table.roleChangedAt)
      .where(isNotNull(table.roleChangedAt)),
  ],
);
