import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { artistGenres, artists } from '../../src/db/schema/artists';
import { genres } from '../../src/db/schema/genres';
import { users } from '../../src/db/schema/users';
import {
  mergeSourceData,
  refreshExistingArtist,
  runArtistRefresh,
  type MergedArtistData,
} from '../../src/modules/artists/ingestion.service';
import { ConflictError } from '../../src/utils/errors';
import { pgErrorCode } from '../../src/utils/pg-error';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). The unit tests only see the
// SELECT ... FOR NO KEY UPDATE and the UPDATE as recorded calls; these run them for real, with the
// merged source data fixed so no network is involved. Every row is created here and deleted afterwards.

const artistIds: string[] = [];
const genreIds: string[] = [];
const userIds: string[] = [];

async function makeArtist(overrides: Partial<typeof artists.$inferInsert> = {}) {
  const tag = randomUUID();
  const [row] = await db
    .insert(artists)
    .values({
      name: `realdb-artist-${tag}`,
      slug: `realdb-artist-${tag}`,
      spotifyId: `realdb-sp-${tag}`,
      // The column default is ADMIN, which would make every fixture an admin-touched artist.
      primarySource: 'SPOTIFY',
      ...overrides,
    })
    .returning();
  if (!row) throw new Error('artist insert returned no row');
  artistIds.push(row.id);
  return row;
}

async function makeGenre(): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(genres)
    .values({ name: `realdb-genre-${tag}`, slug: `realdb-genre-${tag}` })
    .returning({ id: genres.id });
  if (!row) throw new Error('genre insert returned no row');
  genreIds.push(row.id);
  return row.id;
}

async function makeUser(): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(users)
    .values({
      email: `realdb-${tag}@example.test`,
      displayName: `realdb-user-${tag}`,
      role: 'USER',
    })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert returned no row');
  userIds.push(row.id);
  return row.id;
}

/** Rejects if the promise has not settled within ms, so a failed test cannot hang on a lock. */
async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} did not finish within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, guard]);
  } finally {
    clearTimeout(timer);
  }
}

/** Polls (bounded at 5 s, no fixed sleeps) until a backend is blocked by the one on connection `pid`. */
async function waitForWaiterOn(pid: number): Promise<void> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const res = await pool.query(
      'select count(*)::int as n from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))',
      [pid],
    );
    if (Number((res.rows[0] as { n: number }).n) > 0) return;
    if (Date.now() > deadline) throw new Error(`nothing ever blocked on backend ${pid}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

async function artistRow(id: string) {
  const [row] = await db.select().from(artists).where(eq(artists.id, id));
  if (!row) throw new Error('artist vanished');
  return row;
}

async function linkedGenres(artistId: string): Promise<string[]> {
  const rows = await db
    .select({ genreId: artistGenres.genreId })
    .from(artistGenres)
    .where(eq(artistGenres.artistId, artistId));
  return rows.map((r) => r.genreId);
}

function mergedFor(spotifyId: string, overrides: Partial<MergedArtistData> = {}): MergedArtistData {
  const base = mergeSourceData(
    {
      spotifyId,
      name: 'Spotify Name',
      imageUrl: 'https://img/new.jpg',
      spotifyUrl: 'https://open.spotify.com/artist/x',
      genres: [],
      popularity: 50,
      followerCount: 1,
    },
    {
      name: 'Spotify Name',
      mbid: null,
      bio: 'new bio',
      tags: [],
      similarArtists: [],
      listeners: 1,
      playcount: 1,
    },
    null,
  );
  return { ...base, ...overrides };
}

afterEach(async () => {
  // artist_genres cascades with the artist and with the genre.
  if (artistIds.length > 0)
    await db.delete(artists).where(inArray(artists.id, artistIds.splice(0)));
  if (genreIds.length > 0) await db.delete(genres).where(inArray(genres.id, genreIds.splice(0)));
  if (userIds.length > 0) await db.delete(users).where(inArray(users.id, userIds.splice(0)));
});

afterAll(async () => {
  await pool.end();
});

describe('refreshExistingArtist against real Postgres', () => {
  it('writes source fields and replaces genres for an artist with no ADMIN involvement', async () => {
    const oldGenre = await makeGenre();
    const newGenre = await makeGenre();
    const artist = await makeArtist({ name: 'Old', bio: 'old bio', confidence: 'UNVERIFIED' });
    await db.insert(artistGenres).values({ artistId: artist.id, genreId: oldGenre });
    const merged = mergedFor(artist.spotifyId!);

    const result = await db.transaction((tx) =>
      refreshExistingArtist(tx, artist.spotifyId!, merged, [newGenre], ['SPOTIFY', 'LASTFM']),
    );

    const row = await artistRow(artist.id);
    expect(row.name).toBe('Spotify Name');
    expect(row.bio).toBe('new bio');
    expect(row.imageUrl).toBe('https://img/new.jpg');
    expect(row.confidence).toBe('TRUSTED_SOURCE');
    expect(row.primarySource).toBe('SPOTIFY');
    expect(row.slug).toBe(artist.slug);
    expect(row.lastVerifiedAt).not.toBeNull();
    expect(row.fieldProvenance).toMatchObject({ name: 'SPOTIFY', bio: 'LASTFM' });
    expect(await linkedGenres(artist.id)).toEqual([newGenre]);
    expect(result.skippedLocked).toEqual([]);
  });

  it('leaves ADMIN columns, their provenance keys, and ADMIN-locked genres untouched', async () => {
    const adminGenre = await makeGenre();
    const incomingGenre = await makeGenre();
    const artist = await makeArtist({
      name: 'Admin Name',
      bio: 'admin bio',
      primarySource: 'ADMIN',
      confidence: 'ADMIN_VERIFIED',
      fieldProvenance: { name: 'ADMIN', bio: 'ADMIN', genres: 'ADMIN', soundcloudUrl: 'ADMIN' },
    });
    await db.insert(artistGenres).values({ artistId: artist.id, genreId: adminGenre });
    const merged = mergedFor(artist.spotifyId!);

    const result = await db.transaction((tx) =>
      refreshExistingArtist(tx, artist.spotifyId!, merged, [incomingGenre], ['SPOTIFY']),
    );

    const row = await artistRow(artist.id);
    expect(row.name).toBe('Admin Name');
    expect(row.bio).toBe('admin bio');
    expect(row.primarySource).toBe('ADMIN');
    expect(row.confidence).toBe('ADMIN_VERIFIED'); // never downgraded
    expect(row.imageUrl).toBe('https://img/new.jpg'); // unlocked fields still refresh
    expect(row.fieldProvenance).toMatchObject({
      name: 'ADMIN',
      bio: 'ADMIN',
      genres: 'ADMIN',
      soundcloudUrl: 'ADMIN',
      imageUrl: 'SPOTIFY',
    });
    expect(await linkedGenres(artist.id)).toEqual([adminGenre]);
    expect(result.skippedLocked?.sort()).toEqual(['bio', 'name']);
  });

  it('keeps a stored bio when Last.fm returned nothing, but writes a Spotify null', async () => {
    const artist = await makeArtist({
      bio: 'kept',
      imageUrl: 'https://img/old.jpg',
      fieldProvenance: { bio: 'LASTFM', imageUrl: 'SPOTIFY' },
    });
    const merged = mergedFor(artist.spotifyId!, {
      bio: null,
      imageUrl: null,
      fieldProvenance: { name: 'SPOTIFY', spotifyId: 'SPOTIFY' },
    });

    await db.transaction((tx) =>
      refreshExistingArtist(tx, artist.spotifyId!, merged, [], ['SPOTIFY']),
    );

    const row = await artistRow(artist.id);
    expect(row.bio).toBe('kept');
    expect(row.imageUrl).toBeNull();
    expect(row.fieldProvenance).toMatchObject({ bio: 'LASTFM' });
    expect(row.fieldProvenance).not.toHaveProperty('imageUrl');
  });

  it('takes no advisory lock, blocks a FOR NO KEY UPDATE reader, and lets an FK-style FOR KEY SHARE through (no unique column changes)', async () => {
    const artist = await makeArtist();
    const merged = mergedFor(artist.spotifyId!);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let advisoryHeld = -1;

    const refresh = db.transaction(async (tx) => {
      await refreshExistingArtist(tx, artist.spotifyId!, merged, [], ['SPOTIFY']);
      const held = await tx.execute(
        sql`select count(*)::int as n from pg_locks where locktype = 'advisory' and pid = pg_backend_pid()`,
      );
      advisoryHeld = Number((held.rows[0] as { n: number }).n);
      locked();
      await gate; // keep the transaction (and its row lock) open
    });
    refresh.catch(() => undefined); // surfaced by the awaits below; this only avoids an unhandled rejection

    // A refresh that throws before signalling must fail the test, not hang it.
    await Promise.race([lockTaken, refresh]);
    const other = await pool.connect();
    let broken = false;
    try {
      // What an admin PATCH does: lock the same row. It must wait behind the refresh.
      await other.query('begin');
      await other.query(`set local lock_timeout = '300ms'`);
      const blocked = await other
        .query('select id from artists where id = $1 for no key update', [artist.id])
        .then(
          () => null,
          (err: unknown) => pgErrorCode(err),
        );
      expect(blocked).toBe('55P03'); // lock_not_available
      await other.query('rollback');

      // What a pipeline event_artists insert does through its FK: a key-share lock. It must not wait.
      // This holds because the refresh changed no unique column (slug, spotify_id, musicbrainz_id); an
      // UPDATE that changes musicbrainz_id escalates to FOR UPDATE and briefly blocks FK inserts, which
      // the design accepts.
      await other.query('begin');
      await other.query(`set local lock_timeout = '300ms'`);
      const shared = await other.query('select id from artists where id = $1 for key share', [
        artist.id,
      ]);
      expect(shared.rowCount).toBe(1);
      await other.query('rollback');

      release();
      await refresh;
      expect(advisoryHeld).toBe(0);
    } catch (err) {
      broken = true;
      throw err;
    } finally {
      await other.query('rollback').catch(() => undefined);
      other.release(broken ? true : undefined);
      release();
      await refresh.catch(() => undefined);
    }
  });

  it('an already-stored, unchanged musicbrainz_id keeps FOR KEY SHARE unblocked and keeps its provenance', async () => {
    const mbid = randomUUID();
    const artist = await makeArtist({
      musicbrainzId: mbid,
      fieldProvenance: { musicbrainzId: 'LASTFM' },
    });
    const merged = mergedFor(artist.spotifyId!, {
      musicbrainzId: mbid,
      fieldProvenance: { name: 'SPOTIFY', musicbrainzId: 'MUSICBRAINZ' },
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });

    const refresh = db.transaction(async (tx) => {
      await refreshExistingArtist(tx, artist.spotifyId!, merged, [], ['SPOTIFY']);
      locked();
      await gate;
    });
    refresh.catch(() => undefined);

    await Promise.race([lockTaken, refresh]);
    const other = await pool.connect();
    let broken = false;
    try {
      // If musicbrainzId were in SET unconditionally, the row triggers would make this a FOR UPDATE
      // strength lock and this probe would hit 55P03 (the escalation test below shows that path).
      await other.query('begin');
      await other.query(`set local lock_timeout = '300ms'`);
      const shared = await other.query('select id from artists where id = $1 for key share', [
        artist.id,
      ]);
      expect(shared.rowCount).toBe(1);
      await other.query('rollback');

      release();
      await refresh;

      const row = await artistRow(artist.id);
      expect(row.musicbrainzId).toBe(mbid);
      expect(row.fieldProvenance).toMatchObject({ musicbrainzId: 'MUSICBRAINZ' });
    } catch (err) {
      broken = true;
      throw err;
    } finally {
      await other.query('rollback').catch(() => undefined);
      other.release(broken ? true : undefined);
      release();
      await refresh.catch(() => undefined);
    }
  });

  it('accepted escalation: when musicbrainz_id really changes, FOR KEY SHARE waits until the refresh commits', async () => {
    const artist = await makeArtist();
    const merged = mergedFor(artist.spotifyId!, { musicbrainzId: randomUUID() });
    // 'update' is the lock runArtistRefresh uses for a refresh that changes the MBID.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked!: () => void;
    const lockTaken = new Promise<void>((resolve) => {
      locked = resolve;
    });

    const refresh = db.transaction(async (tx) => {
      await refreshExistingArtist(tx, artist.spotifyId!, merged, [], ['SPOTIFY'], 'update');
      locked();
      await gate;
    });
    refresh.catch(() => undefined);

    await Promise.race([lockTaken, refresh]);
    const other = await pool.connect();
    let broken = false;
    try {
      // The UPDATE names a unique column, so the tuple lock is FOR UPDATE strength and the
      // pipeline's FK key-share lock must wait. The design accepts this: it is brief.
      await other.query('begin');
      await other.query(`set local lock_timeout = '300ms'`);
      const blocked = await other
        .query('select id from artists where id = $1 for key share', [artist.id])
        .then(
          () => null,
          (err: unknown) => pgErrorCode(err),
        );
      expect(blocked).toBe('55P03');
      await other.query('rollback');

      release();
      await refresh;

      await other.query('begin');
      const free = await other.query('select id from artists where id = $1 for key share', [
        artist.id,
      ]);
      expect(free.rowCount).toBe(1);
      await other.query('rollback');
      expect((await artistRow(artist.id)).musicbrainzId).toBe(merged.musicbrainzId);
    } catch (err) {
      broken = true;
      throw err;
    } finally {
      await other.query('rollback').catch(() => undefined);
      other.release(broken ? true : undefined);
      release();
      await refresh.catch(() => undefined);
    }
  });

  it('waits behind an open admin edit and then sees its committed row (the locked read, not just the UPDATE, takes the lock)', async () => {
    const artist = await makeArtist({ name: 'Before', fieldProvenance: {} });
    const merged = mergedFor(artist.spotifyId!); // would write name 'Spotify Name'
    const admin = await pool.connect();
    let broken = false;
    let refresh: Promise<Awaited<ReturnType<typeof refreshExistingArtist>>> | undefined;
    try {
      // The admin PATCH: lock the row, edit it, stamp ADMIN, and stay open.
      await admin.query('begin');
      const pidRes = await admin.query('select pg_backend_pid() as pid');
      const adminPid = Number((pidRes.rows[0] as { pid: number }).pid);
      await admin.query('select id from artists where id = $1 for no key update', [artist.id]);
      await admin.query(
        `update artists set name = 'Admin Name', field_provenance = '{"name":"ADMIN"}'::jsonb where id = $1`,
        [artist.id],
      );

      refresh = db.transaction((tx) =>
        refreshExistingArtist(tx, artist.spotifyId!, merged, [], ['SPOTIFY']),
      );
      refresh.catch(() => undefined);

      // Wait until the refresh is really blocked on the admin's lock; no fixed sleeps.
      const deadline = Date.now() + 5000;
      let waiting = 0;
      while (Date.now() < deadline) {
        const res = await pool.query(
          'select count(*)::int as n from pg_stat_activity where $1::int = any(pg_blocking_pids(pid))',
          [adminPid],
        );
        waiting = Number((res.rows[0] as { n: number }).n);
        if (waiting > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      if (waiting === 0) {
        throw new Error('refresh never blocked on the open admin transaction within 5s');
      }

      await admin.query('commit');
      const result = await refresh;

      const row = await artistRow(artist.id);
      expect(row.name).toBe('Admin Name');
      expect(row.fieldProvenance).toMatchObject({ name: 'ADMIN' });
      expect(result.skippedLocked).toContain('name');
      expect(result.name).toBe('Admin Name');
    } catch (err) {
      broken = true;
      throw err;
    } finally {
      await admin.query('rollback').catch(() => undefined);
      admin.release(broken ? true : undefined);
      if (refresh) await refresh.catch(() => undefined);
    }
  });
});

describe('runArtistRefresh against real Postgres', () => {
  it("a refresh that changes the MBID takes FOR UPDATE from the start, so a holder's own follow insert cannot deadlock with it", async () => {
    const user = await makeUser();
    const artist = await makeArtist();
    const merged = mergedFor(artist.spotifyId!, { musicbrainzId: randomUUID() });

    // A pipeline-style transaction that has passed an FK check (FOR KEY SHARE on the artist), and then
    // follows the artist, which fires the trigger that updates the artist row.
    const holder = await pool.connect();
    let refresh: Promise<unknown> | undefined;
    let broken = false;
    try {
      await holder.query('begin');
      await holder.query(`set local lock_timeout = '8s'`); // hang guard
      const pidRes = await holder.query('select pg_backend_pid() as pid');
      const holderPid = Number((pidRes.rows[0] as { pid: number }).pid);
      await holder.query('select id from artists where id = $1 for key share', [artist.id]);

      // Attempt 1 (NO KEY UPDATE) finds the MBID change and gives up; attempt 2 (FOR UPDATE) queues on the holder.
      refresh = runArtistRefresh(artist.spotifyId!, merged, [], ['SPOTIFY']);
      refresh.catch(() => undefined);
      await waitForWaiterOn(holderPid);

      await within(
        holder.query('insert into user_artist_follows (user_id, artist_id) values ($1, $2)', [
          user,
          artist.id,
        ]),
        3000,
        'follow insert behind the queued refresh',
      );
      await holder.query('commit');
      await within(refresh, 10_000, 'refresh');
    } catch (err) {
      broken = true;
      throw err;
    } finally {
      await holder.query('rollback').catch(() => undefined);
      holder.release(broken ? true : undefined);
      if (refresh) await refresh.catch(() => undefined);
    }

    const row = await artistRow(artist.id);
    expect(row.musicbrainzId).toBe(merged.musicbrainzId);
    expect(row.followerCount).toBe(1);
  });

  it('turns an MBID already held by another artist into a 409 and leaves the refreshed artist untouched', async () => {
    const mbid = randomUUID();
    await makeArtist({ musicbrainzId: mbid });
    const verifiedAt = new Date('2026-01-01T00:00:00Z');
    const artist = await makeArtist({ name: 'Untouched', lastVerifiedAt: verifiedAt });
    const merged = mergedFor(artist.spotifyId!, { musicbrainzId: mbid });

    const err = await runArtistRefresh(artist.spotifyId!, merged, [], ['SPOTIFY']).catch(
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ field: 'musicbrainzId' });
    const row = await artistRow(artist.id);
    expect(row.name).toBe('Untouched');
    expect(row.musicbrainzId).toBeNull();
    expect(row.lastVerifiedAt?.getTime()).toBe(verifiedAt.getTime());
  });
});
