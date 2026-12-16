import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, like, or, sql } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { syncStatus } from '../../src/db/schema/admin';
import { artists } from '../../src/db/schema/artists';
import { events } from '../../src/db/schema/events';
import { venues } from '../../src/db/schema/venues';
import { incomingEvents } from '../../src/db/schema/event-sources';
import { fetchAllEvents } from '../../src/integrations/ticketmaster';
import { sanitizeJson } from '../../src/integrations/sanitize';
import { syncTicketmaster, TM_TARGET_STATES } from '../../src/modules/admin/sync.service';
import { ingestBySpotifyId } from '../../src/modules/artists/ingestion.service';
import { logger } from '../../src/utils/logger';
import { pgErrorCode } from '../../src/utils/pg-error';

// RD-12 and RD-13. Real Postgres, migrations applied (see vitest.realdb.config.ts). Ticketmaster and
// the artist providers are stubbed at the network edge; the sanitizer, the staging catch, the drain
// and every database write are real. RD-12b/c bypass the sanitizer so the real driver errors reach
// the per-record catch.

vi.mock('../../src/integrations/ticketmaster', () => ({ fetchAllEvents: vi.fn() }));
vi.mock('../../src/integrations/sanitize', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/integrations/sanitize')>();
  return { ...actual, sanitizeJson: vi.fn(actual.sanitizeJson) };
});
vi.mock('../../src/config/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/config/index')>();
  return {
    ...actual,
    config: {
      ...actual.config,
      spotify: { clientId: 'rd13-client', clientSecret: 'rd13-secret' },
      lastfm: { apiKey: 'rd13-key' },
    },
  };
});

const actualSanitizeJson = (
  await vi.importActual<typeof import('../../src/integrations/sanitize')>(
    '../../src/integrations/sanitize',
  )
).sanitizeJson;

const PREFIX = `rd12-${randomUUID().slice(0, 8)}`;
const DAY_MS = 24 * 60 * 60 * 1000;

interface FixtureOptions {
  id: string;
  name: string;
  venue: string;
  attraction: string;
  day: number;
  info?: string;
  extra?: Record<string, unknown>;
}

/** A Discovery-shaped record. Each fixture gets its own day (more than the dedup candidate window apart) and venue, so dedup creates one event each. */
function tmRecord(o: FixtureOptions): Record<string, unknown> {
  return {
    id: o.id,
    name: o.name,
    info: o.info ?? 'Doors at eight',
    dates: { start: { dateTime: new Date(Date.now() + (40 + o.day * 5) * DAY_MS).toISOString() } },
    _embedded: {
      venues: [{ name: o.venue, city: { name: 'Testville' }, state: { stateCode: 'NY' } }],
      attractions: [{ name: o.attraction }],
    },
    ...o.extra,
  };
}

const good = () =>
  tmRecord({
    id: `${PREFIX}-good`,
    name: `${PREFIX} Good Show`,
    venue: `${PREFIX} Good Hall`,
    attraction: `${PREFIX} Good Act`,
    day: 1,
  });
const good2 = () =>
  tmRecord({
    id: `${PREFIX}-good2`,
    name: `${PREFIX} Second Show`,
    venue: `${PREFIX} Second Hall`,
    attraction: `${PREFIX} Second Act`,
    day: 2,
  });
const nul = () =>
  tmRecord({
    id: `${PREFIX}-nul`,
    name: `${PREFIX} Nul\u0000 Show`,
    venue: `${PREFIX} Nul\u0000 Hall`,
    attraction: `${PREFIX} Nul\u0000 Act`,
    day: 3,
    extra: { 'meta\u0000key': 'value' },
  });
const sur = () =>
  tmRecord({
    id: `${PREFIX}-sur`,
    name: `${PREFIX} Sur\uD800 Show`,
    venue: `${PREFIX} Sur Hall`,
    attraction: `${PREFIX} Sur\uD800 Act`,
    info: 'Info\uDC00 text',
    day: 4,
    extra: { 'bad\uD800key': 'value' },
  });
const nulId = () =>
  tmRecord({
    id: `${PREFIX}-nulid\u0000`,
    name: `${PREFIX} Zebra Parade`,
    venue: `${PREFIX} Quartz Pavilion`,
    attraction: `${PREFIX} Marmalade Band`,
    day: 5,
  });
const boom = () =>
  tmRecord({
    id: `${PREFIX}-boom`,
    name: `${PREFIX} Boom Show`,
    venue: `${PREFIX} Boom Hall`,
    attraction: `${PREFIX} Boom Act`,
    day: 6,
  });

function serveFromFirstState(records: Array<Record<string, unknown>>): void {
  vi.mocked(fetchAllEvents).mockImplementation(async ({ stateCode }) =>
    stateCode === TM_TARGET_STATES[0] ? (records as never) : [],
  );
}

function bypassSanitizer(): void {
  vi.mocked(sanitizeJson).mockImplementation((value) => value);
}

async function prefixRows() {
  return db
    .select()
    .from(incomingEvents)
    .where(like(incomingEvents.externalId, `${PREFIX}%`));
}

async function tickerStatus() {
  const [row] = await db.select().from(syncStatus).where(eq(syncStatus.sourceType, 'TICKETMASTER'));
  return row;
}

async function cleanup(): Promise<void> {
  const eventRows = await db
    .select({ id: events.id })
    .from(events)
    .where(like(events.title, `${PREFIX}%`));
  const eventIds = eventRows.map((row) => row.id);
  // incoming_events.matched_event_id is NO ACTION, so staged rows go before their events.
  await db
    .delete(incomingEvents)
    .where(
      or(
        like(incomingEvents.externalId, `${PREFIX}%`),
        ...(eventIds.length > 0 ? [inArray(incomingEvents.matchedEventId, eventIds)] : []),
      ),
    );
  if (eventIds.length > 0) await db.delete(events).where(inArray(events.id, eventIds));
  await db.delete(venues).where(like(venues.name, `${PREFIX}%`));
  await db.delete(artists).where(like(artists.name, `${PREFIX}%`));
}

beforeAll(async () => {
  // The drain is global, so leftover PENDING rows from elsewhere would make the counters inexact.
  const [pending] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(incomingEvents)
    .where(eq(incomingEvents.status, 'PENDING'));
  expect(pending?.n).toBe(0);
});

beforeEach(async () => {
  await db.delete(syncStatus).where(eq(syncStatus.sourceType, 'TICKETMASTER'));
});

afterEach(async () => {
  vi.mocked(sanitizeJson).mockImplementation(actualSanitizeJson);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await cleanup();
});

afterAll(async () => {
  try {
    await db.delete(syncStatus).where(eq(syncStatus.sourceType, 'TICKETMASTER'));
    const left = await db.execute(sql`select tgname from pg_trigger where tgname like 'rd12%'`);
    expect(left.rows).toHaveLength(0);
  } finally {
    await pool.end();
  }
});

describe('RD-12: Ticketmaster poison records against real Postgres', () => {
  it('RD-12a stages and processes records with NUL and lone surrogates once sanitized', async () => {
    serveFromFirstState([nul(), sur(), nulId(), good()]);

    const result = await syncTicketmaster();

    expect(result).toMatchObject({ eventsStaged: 4, eventsRejected: 0, eventsSanitized: 3 });
    const rows = await prefixRows();
    expect(rows).toHaveLength(4);
    expect(rows.every((row) => row.status === 'PROCESSED')).toBe(true);
    expect(new Set(rows.map((row) => row.externalId))).toEqual(
      new Set([`${PREFIX}-nul`, `${PREFIX}-sur`, `${PREFIX}-nulid`, `${PREFIX}-good`]),
    );

    const nulRow = rows.find((row) => row.externalId === `${PREFIX}-nul`)!;
    expect((nulRow.rawData as { name: string }).name).toBe(`${PREFIX} Nul Show`);
    expect(Object.keys(nulRow.rawData as object)).toContain('metakey');
    const surRow = rows.find((row) => row.externalId === `${PREFIX}-sur`)!;
    expect((surRow.rawData as { name: string }).name).toBe(`${PREFIX} Sur\uFFFD Show`);
    expect((surRow.rawData as { info: string }).info).toBe('Info\uFFFD text');

    const matched = rows.map((row) => row.matchedEventId);
    expect(matched.every((id): id is string => id !== null)).toBe(true);
    expect(new Set(matched).size).toBe(4);
    const titles = (
      await db
        .select({ title: events.title })
        .from(events)
        .where(inArray(events.id, matched as string[]))
    ).map((row) => row.title);
    expect(titles.sort()).toEqual(
      [
        `${PREFIX} Good Show`,
        `${PREFIX} Nul Show`,
        `${PREFIX} Zebra Parade`,
        `${PREFIX} Sur\uFFFD Show`,
      ].sort(),
    );

    const status = await tickerStatus();
    expect(status?.lastError).toBeNull();
    expect(status?.lastSuccessAt).toBeInstanceOf(Date);
  });

  it('RD-12b skips records the real driver rejects (22P05, 22P02, 22021) and still drains', async () => {
    bypassSanitizer();
    serveFromFirstState([nul(), sur(), nulId(), good()]);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);

    const result = await syncTicketmaster();

    expect(result).toMatchObject({ eventsRejected: 3, eventsStaged: 1, eventsSanitized: 0 });
    expect(warn.mock.calls.map(([fields]) => (fields as { reason: string }).reason).sort()).toEqual(
      ['22021', '22P02', '22P05'],
    );
    const rows = await prefixRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ externalId: `${PREFIX}-good`, status: 'PROCESSED' });
    const status = await tickerStatus();
    expect(status?.lastSuccessAt).toBeInstanceOf(Date);
    expect(status?.lastError).toBe(
      'Succeeded; 3 of 4 records rejected at staging (22P05: 1, 22P02: 1, 22021: 1)',
    );
  });

  it('RD-12c fails the run, payload-free, when every record is rejected', async () => {
    bypassSanitizer();
    serveFromFirstState([nul(), sur()]);

    await expect(syncTicketmaster()).rejects.toThrow(
      'All 2 Ticketmaster records were rejected at staging',
    );

    const status = await tickerStatus();
    expect(status?.lastFailureAt).toBeInstanceOf(Date);
    expect(status?.lastError).toBe(
      'All 2 Ticketmaster records were rejected at staging (22P05: 1, 22P02: 1)',
    );
    expect(status?.lastSuccessAt).toBeNull();
    expect(await prefixRows()).toHaveLength(0);
  });

  it('RD-12d aborts on a real 57014, leaves staged rows pending and keeps payload out of last_error', async () => {
    await db.execute(sql`drop trigger if exists rd12_boom on incoming_events`);
    await db.execute(sql`drop function if exists rd12_boom_fn()`);
    await db.execute(
      sql.raw(`
      create function rd12_boom_fn() returns trigger language plpgsql as $$
      begin
        if new.external_id like 'rd12-%-boom' then
          raise exception 'rd12 test cancel' using errcode = 'query_canceled';
        end if;
        return new;
      end $$`),
    );
    await db.execute(
      sql`create trigger rd12_boom before insert on incoming_events for each row execute function rd12_boom_fn()`,
    );
    try {
      serveFromFirstState([good(), boom(), good2()]);

      const failure = await syncTicketmaster().then(
        () => undefined,
        (err: unknown) => err,
      );

      expect(failure).toBeDefined();
      expect(pgErrorCode(failure)).toBe('57014');
      const rows = await prefixRows();
      expect(rows.map((row) => [row.externalId, row.status])).toEqual([
        [`${PREFIX}-good`, 'PENDING'],
      ]);
      const status = await tickerStatus();
      expect(status?.lastError).toBe('Database error (57014) during Ticketmaster sync');
      expect(status?.lastError).not.toContain(PREFIX);
      expect(status?.lastError).not.toContain('params:');
      expect(status?.lastSuccessAt).toBeNull();
    } finally {
      await db.execute(sql`drop trigger if exists rd12_boom on incoming_events`);
      await db.execute(sql`drop function if exists rd12_boom_fn()`);
    }
  });
});

describe('RD-13: artist ingest with poisoned provider JSON against real Postgres', () => {
  it('writes cleaned values and a null musicbrainz_id', async () => {
    const spotifyId = `${PREFIX}-sp`;
    const routes: Array<[string, unknown]> = [
      [
        'accounts.spotify.com/api/token',
        { access_token: 'rd13-token', token_type: 'Bearer', expires_in: 3600 },
      ],
      [
        `api.spotify.com/v1/artists/${spotifyId}`,
        {
          id: spotifyId,
          name: `${PREFIX} Art\u0000ist`,
          images: [],
          external_urls: { spotify: `https://open.spotify.com/artist/${spotifyId}` },
          genres: ['elec\u0000tronic'],
          popularity: 50,
          followers: { total: 10 },
        },
      ],
      [
        'ws.audioscrobbler.com',
        {
          artist: {
            name: `${PREFIX} Artist`,
            mbid: 'not-a-uuid',
            bio: { summary: 'Bio \uD800 te\u0000xt' },
            tags: { tag: [{ name: 'house\u0000' }] },
            similar: { artist: [] },
            stats: { listeners: '1', playcount: '2' },
          },
        },
      ],
      ['musicbrainz.org', { artists: [] }],
    ];
    vi.stubGlobal('fetch', async (input: string | URL) => {
      const url = String(input);
      const hit = routes.find(([fragment]) => url.includes(fragment));
      if (!hit) throw new Error('RD-13: unexpected URL fetched');
      return new Response(JSON.stringify(hit[1]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const result = await ingestBySpotifyId(spotifyId);

    expect(result.isNew).toBe(true);
    const [row] = await db.select().from(artists).where(eq(artists.spotifyId, spotifyId));
    expect(row?.name).toBe(`${PREFIX} Artist`);
    expect(row?.bio).toBe('Bio \uFFFD text');
    expect(row?.musicbrainzId).toBeNull();
  });
});
