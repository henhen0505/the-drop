import type { AdminVenueField } from '@the-drop/types';

// A local runtime list: @the-drop/types is a CommonJS build and a runtime import from it breaks
// `vite build`. `satisfies Record<...>` makes the compiler fail here if the union gains or loses a field.
export const VENUE_FIELD_LABELS = {
  name: 'Name',
  slug: 'Slug',
  address: 'Address',
  city: 'City',
  state: 'State',
  country: 'Country',
  postalCode: 'Postal code',
  latitude: 'Latitude',
  longitude: 'Longitude',
  timezone: 'Timezone',
  capacity: 'Capacity',
  venueType: 'Venue type',
  imageUrl: 'Image URL',
  typicalAgeRestriction: 'Typical age restriction',
  typicalBagPolicy: 'Typical bag policy',
} satisfies Record<AdminVenueField, string>;

/** Display label for a field name the API returned, falling back to the raw name. */
export function venueFieldLabel(field: string): string {
  return (VENUE_FIELD_LABELS as Record<string, string>)[field] ?? field;
}
