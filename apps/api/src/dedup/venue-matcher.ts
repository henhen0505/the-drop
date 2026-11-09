import { and, eq, ne, sql } from 'drizzle-orm';
import type { SourceType } from '@the-drop/types';
import { events } from '../db/schema/events';
import { venues } from '../db/schema/venues';
import { isValidTimeZone } from '../utils/timezone';
import { slugify, slugifyWithSuffix } from '../utils/slug';
import { VENUE_REUSE_THRESHOLD } from './config';
import { confidenceForSource } from './merge-rules';
import { normalize } from './normalizer';
import { trigramSimilarity } from './similarity';
import type { DbTx, NormalizedEvent } from './types';

/*
 * Sync-summary counters (PT-a). The Ticketmaster field paths for zone and coordinates are
 * unverified, so a wrong path would otherwise be a silent no-op: sync.service logs these after each
 * run. Module-level because resolveVenue's signature is fixed; syncs are not run concurrently.
 */
export interface GeoCounters {
  venuesFilled: number;
  eventTimezonesSet: number;
  tmRecordsMissingGeo: number;
}

const geoCounters: GeoCounters = { venuesFilled: 0, eventTimezonesSet: 0, tmRecordsMissingGeo: 0 };

/** Returns the counts since the last call and resets them. */
export function takeGeoCounters(): GeoCounters {
  const snapshot = { ...geoCounters };
  geoCounters.venuesFilled = 0;
  geoCounters.eventTimezonesSet = 0;
  geoCounters.tmRecordsMissingGeo = 0;
  return snapshot;
}

export function countEventTimezonesSet(n = 1): void {
  geoCounters.eventTimezonesSet += n;
}

type IncomingGeo = Pick<NormalizedEvent, 'venueTimezone' | 'venueLatitude' | 'venueLongitude'>;

interface UsableGeo {
  timezone: string | null;
  coordinates: { latitude: number; longitude: number } | null;
}

/** Re-checks the extractor's output (staged data may predate it): zone valid, pair finite, in range, not (0, 0). */
function usableGeo(incoming: IncomingGeo): UsableGeo {
  const zone = incoming.venueTimezone;
  const timezone = typeof zone === 'string' && zone !== '' && isValidTimeZone(zone) ? zone : null;
  const lat = incoming.venueLatitude;
  const lng = incoming.venueLongitude;
  const ok =
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180 &&
    !(lat === 0 && lng === 0);
  return { timezone, coordinates: ok ? { latitude: lat, longitude: lng } : null };
}

/**
 * Updates only events at the venue whose timezone has no provenance key and that are not admin-ranked,
 * and does not stamp them, so they keep following the venue. Admin-created events are always
 * primarySource ADMIN / ADMIN_VERIFIED, so a venue timezone fix never reaches them; that is intended
 * (an admin owns that event's zone). The IS DISTINCT FROM guard keeps unchanged rows from being rewritten.
 * Called by fillVenueGeo; P10 calls it when an admin changes a venue's timezone. The design doc names
 * this helper differently at two places (applyVenueTimezoneToDefaultedEvents near line 1169,
 * syncVenueTimezoneToEvents in the PT-a section near line 2103); the PT-a name is the one used here.
 */
export async function syncVenueTimezoneToEvents(
  tx: DbTx,
  venueId: string,
  timezone: string,
): Promise<number> {
  const updated = await tx
    .update(events)
    .set({ timezone })
    .where(
      and(
        eq(events.venueId, venueId),
        sql`not (${events.fieldProvenance} ? 'timezone')`,
        ne(events.confidence, 'ADMIN_VERIFIED'),
        ne(events.primarySource, 'ADMIN'),
        sql`${events.timezone} is distinct from ${timezone}`,
      ),
    )
    .returning({ id: events.id });
  return updated.length;
}

/**
 * Fills a venue's timezone and coordinates (the pair is one field) from a source. Each write is one
 * guarded UPDATE: the WHERE re-evaluates against the newest row version under READ COMMITTED, so a
 * value an admin committed in between is never overwritten. Rule: provenance is not 'ADMIN', and the
 * current value is null or was stamped by this same source; IS DISTINCT FROM skips unchanged values
 * so the updated_at trigger does not bump on every sync. A timezone change cascades to the venue's events.
 */
export async function fillVenueGeo(
  tx: DbTx,
  venueId: string,
  incoming: Partial<IncomingGeo>,
  source: SourceType,
): Promise<{ timezoneChanged: boolean; coordinatesChanged: boolean }> {
  const { timezone, coordinates } = usableGeo({
    venueTimezone: incoming.venueTimezone ?? null,
    venueLatitude: incoming.venueLatitude ?? null,
    venueLongitude: incoming.venueLongitude ?? null,
  });
  // The field name is a fixed literal; only bound parameters carry values.
  const tzProv = sql`(${venues.fieldProvenance} ->> 'timezone')`;
  const latProv = sql`(${venues.fieldProvenance} ->> 'latitude')`;
  const lngProv = sql`(${venues.fieldProvenance} ->> 'longitude')`;
  let timezoneChanged = false;
  let coordinatesChanged = false;

  if (timezone) {
    const rows = await tx
      .update(venues)
      .set({
        timezone,
        fieldProvenance: sql`jsonb_set(${venues.fieldProvenance}, '{timezone}', to_jsonb(${source}::text))`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(venues.id, venueId),
          sql`coalesce(${tzProv}, '') <> 'ADMIN'`,
          sql`(${venues.timezone} is null or ${tzProv} = ${source})`,
          sql`${venues.timezone} is distinct from ${timezone}`,
        ),
      )
      .returning({ id: venues.id });
    timezoneChanged = rows.length > 0;
    if (timezoneChanged) {
      geoCounters.eventTimezonesSet += await syncVenueTimezoneToEvents(tx, venueId, timezone);
    }
  }

  if (coordinates) {
    const rows = await tx
      .update(venues)
      .set({
        latitude: coordinates.latitude,
        longitude: coordinates.longitude,
        fieldProvenance: sql`jsonb_set(jsonb_set(${venues.fieldProvenance}, '{latitude}', to_jsonb(${source}::text)), '{longitude}', to_jsonb(${source}::text))`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(venues.id, venueId),
          sql`coalesce(${latProv}, '') <> 'ADMIN'`,
          sql`coalesce(${lngProv}, '') <> 'ADMIN'`,
          sql`(${venues.latitude} is null or ${venues.longitude} is null or (${latProv} = ${source} and ${lngProv} = ${source}))`,
          sql`(${venues.latitude} is distinct from ${coordinates.latitude} or ${venues.longitude} is distinct from ${coordinates.longitude})`,
        ),
      )
      .returning({ id: venues.id });
    coordinatesChanged = rows.length > 0;
  }

  if (timezoneChanged || coordinatesChanged) geoCounters.venuesFilled += 1;
  return { timezoneChanged, coordinatesChanged };
}

/**
 * Finds or creates the canonical venue for an incoming event. Order: provider venue ID,
 * then fuzzy name match within the city, then create. Returns null when the source gave us
 * no venue name/city to work with (venues.city is NOT NULL).
 */
export async function resolveVenue(
  tx: DbTx,
  incoming: NormalizedEvent,
  source: SourceType,
): Promise<string | null> {
  if (!incoming.venueName || !incoming.venueCity) return null;

  if (source === 'TICKETMASTER') {
    const geo = usableGeo(incoming);
    if (!geo.timezone && !geo.coordinates) geoCounters.tmRecordsMissingGeo += 1;
  }

  if (incoming.venueTicketmasterId) {
    const [hit] = await tx
      .select({ id: venues.id })
      .from(venues)
      .where(eq(venues.ticketmasterId, incoming.venueTicketmasterId))
      .limit(1);
    if (hit) {
      await fillVenueGeo(tx, hit.id, incoming, source);
      return hit.id;
    }
  }

  if (incoming.venueSeatgeekId) {
    const [hit] = await tx
      .select({ id: venues.id })
      .from(venues)
      .where(eq(venues.seatgeekId, incoming.venueSeatgeekId))
      .limit(1);
    if (hit) {
      await fillVenueGeo(tx, hit.id, incoming, source);
      return hit.id;
    }
  }

  const inCity = await tx
    .select({
      id: venues.id,
      name: venues.name,
      ticketmasterId: venues.ticketmasterId,
      seatgeekId: venues.seatgeekId,
    })
    .from(venues)
    .where(sql`lower(${venues.city}) = ${incoming.venueCity.toLowerCase()}`);

  const incomingName = normalize(incoming.venueName, 'venue');
  let best: (typeof inCity)[number] | null = null;
  let bestScore = 0;
  for (const venue of inCity) {
    const score = trigramSimilarity(incomingName, normalize(venue.name, 'venue'));
    if (score >= VENUE_REUSE_THRESHOLD && score > bestScore) {
      best = venue;
      bestScore = score;
    }
  }

  if (best) {
    const backfill: { ticketmasterId?: string; seatgeekId?: string } = {};
    if (!best.ticketmasterId && incoming.venueTicketmasterId) {
      backfill.ticketmasterId = incoming.venueTicketmasterId;
    }
    if (!best.seatgeekId && incoming.venueSeatgeekId) {
      backfill.seatgeekId = incoming.venueSeatgeekId;
    }
    if (Object.keys(backfill).length > 0) {
      await tx
        .update(venues)
        .set({ ...backfill, updatedAt: new Date() })
        .where(eq(venues.id, best.id));
    }
    await fillVenueGeo(tx, best.id, incoming, source);
    return best.id;
  }

  const baseSlug = slugify(incoming.venueName);
  const [slugTaken] = await tx
    .select({ id: venues.id })
    .from(venues)
    .where(eq(venues.slug, baseSlug))
    .limit(1);

  const geo = usableGeo(incoming);
  const provenance: Record<string, string> = { name: source, city: source };
  if (geo.timezone) provenance.timezone = source;
  if (geo.coordinates) {
    provenance.latitude = source;
    provenance.longitude = source;
  }

  const [created] = await tx
    .insert(venues)
    .values({
      name: incoming.venueName,
      slug: slugTaken ? slugifyWithSuffix(incoming.venueName) : baseSlug,
      city: incoming.venueCity,
      state: incoming.venueState?.toUpperCase() ?? null,
      country: 'US',
      ticketmasterId: incoming.venueTicketmasterId,
      seatgeekId: incoming.venueSeatgeekId,
      primarySource: source,
      confidence: confidenceForSource(source),
      timezone: geo.timezone,
      latitude: geo.coordinates?.latitude ?? null,
      longitude: geo.coordinates?.longitude ?? null,
      fieldProvenance: provenance,
      lastVerifiedAt: new Date(),
    })
    .returning({ id: venues.id });

  if (!created) throw new Error('Failed to create venue');
  if (geo.timezone || geo.coordinates) geoCounters.venuesFilled += 1;
  return created.id;
}
