import { writeFileSync } from 'node:fs';
import { expect, test as setup } from '@playwright/test';
import pg from 'pg';
import {
  loginViaApi,
  registerViaApi,
  SEED_FILE,
  type ArtistRef,
  type EventRef,
  type Seed,
  type VenueRef,
} from './support';

// Runs once per run, after the webServers are up and before every other project. The database is
// fresh (start-api.mjs recreates it), so names are fixed and the seed needs no cleanup.
//
// There is no Ticketmaster data (the key is pending), so the catalog is built through the admin API.
// The admin account is registered normally and promoted with SQL, as tests/realdb sets roles: the
// app has no way to create the first admin. Ticket links have no admin endpoint (they come from a
// sync or an approved submission), so the curated event's link is inserted directly.

const TICKET_URL = 'https://tickets.example.test/e2e-warehouse-rave';

interface GenreNode {
  id: string;
  name: string;
  children: GenreNode[];
}

function daysFromNow(days: number): string {
  const date = new Date();
  date.setUTCDate(date.getUTCDate() + days);
  date.setUTCHours(3, 0, 0, 0); // 22:00 or 23:00 in New York the evening before
  return date.toISOString();
}

async function withDb<T>(run: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: process.env.E2E_DATABASE_URL });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

setup('seed the catalog', async ({ request }) => {
  // Fails fast, with a clear reason, if the preload that relaxes rate limits did not apply.
  const genresResponse = await request.get('/api/v1/genres');
  expect(Number(genresResponse.headers()['x-ratelimit-limit'])).toBeGreaterThan(1000);
  const genres = ((await genresResponse.json()) as { data: GenreNode[] }).data;
  const genreId = (name: string) => {
    const found = genres.flatMap((g) => [g, ...g.children]).find((g) => g.name === name);
    if (!found) throw new Error(`genre ${name} is not seeded`);
    return found.id;
  };

  const admin = await registerViaApi(request, 'admin');
  await withDb((db) => db.query("UPDATE users SET role = 'ADMIN' WHERE email = $1", [admin.email]));
  const token = await loginViaApi(request, admin);
  const headers = { Authorization: `Bearer ${token}` };

  async function create<T>(url: string, data: object): Promise<T> {
    const response = await request.post(url, { data, headers });
    expect(response.status(), `${url}: ${await response.text()}`).toBe(201);
    return ((await response.json()) as { data: T }).data;
  }

  const venue = async (body: Record<string, unknown>): Promise<VenueRef> => {
    const row = await create<VenueRef>('/api/v1/admin/venues', body);
    return { id: row.id, name: row.name, city: row.city };
  };
  const artist = async (name: string): Promise<ArtistRef> => {
    const row = await create<ArtistRef>('/api/v1/admin/artists', {
      name,
      genreIds: [genreId('Melodic Techno')],
    });
    return { id: row.id, name: row.name };
  };
  const event = async (body: Record<string, unknown>): Promise<EventRef & { updatedAt: string }> =>
    create('/api/v1/admin/events', { status: 'PUBLISHED', ...body });

  const venues = {
    main: await venue({
      name: 'E2E Warehouse',
      address: '1 Test Street',
      city: 'Brooklyn',
      state: 'NY',
      timezone: 'America/New_York',
      typicalAgeRestriction: '21+',
    }),
    chicago: await venue({
      name: 'E2E Lakeside Club',
      city: 'Chicago',
      state: 'IL',
      timezone: 'America/Chicago',
    }),
    geo: await venue({
      name: 'E2E Coordinates Hall',
      city: 'Queens',
      state: 'NY',
      timezone: 'America/New_York',
    }),
  };

  const artists = {
    headliner: await artist('E2E Headliner'),
    opener: await artist('E2E Opener'),
  };

  const curated = await event({
    title: 'E2E Warehouse Rave',
    startsAt: daysFromNow(30),
    venueId: venues.main.id,
    artistIds: [artists.headliner.id, artists.opener.id],
    genreIds: [genreId('Melodic Techno')],
    description: 'An all-night warehouse party for the e2e suite.',
    ageRestriction: '21+',
    doorTime: '21:00',
    reentryPolicy: 'No re-entry after midnight.',
    bagPolicy: 'Clear bags up to 12 x 12 inches.',
    prohibitedItems: 'Glass, aerosols and totems.',
    dressCode: 'Comfortable shoes.',
  });
  const empty = await event({ title: 'E2E Bare Listing', startsAt: daysFromNow(31) });
  const cancelled = await event({
    title: 'E2E Cancelled Night',
    startsAt: daysFromNow(32),
    venueId: venues.main.id,
  });
  const chicago = await event({
    title: 'E2E Lakeside Night',
    startsAt: daysFromNow(33),
    venueId: venues.chicago.id,
  });

  const cancel = await request.patch(`/api/v1/admin/events/${cancelled.id}`, {
    headers,
    data: { expectedUpdatedAt: cancelled.updatedAt, status: 'CANCELLED' },
  });
  expect(cancel.status(), await cancel.text()).toBe(200);

  await withDb((db) =>
    db.query(
      `INSERT INTO ticket_links
         (event_id, vendor_name, vendor_classification, url, price_min_cents, price_max_cents,
          ticket_type, source_type)
       VALUES ($1, 'E2E Tickets', 'OFFICIAL', $2, 3000, 4500, 'GA', 'ADMIN')`,
      [curated.id, TICKET_URL],
    ),
  );

  const ref = (e: EventRef): EventRef => ({ id: e.id, slug: e.slug, title: e.title });
  const seed: Seed = {
    admin,
    venues,
    artists,
    events: {
      curated: ref(curated),
      empty: ref(empty),
      cancelled: ref(cancelled),
      chicago: ref(chicago),
    },
    ticketUrl: TICKET_URL,
  };
  writeFileSync(SEED_FILE, JSON.stringify(seed, null, 2));
});
