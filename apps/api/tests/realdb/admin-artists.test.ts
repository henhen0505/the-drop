import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq, inArray, like, or, sql } from 'drizzle-orm';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { artistGenres, artists } from '../../src/db/schema/artists';
import { eventArtists, events } from '../../src/db/schema/events';
import { genres } from '../../src/db/schema/genres';
import { users } from '../../src/db/schema/users';
import {
  createAdminArtist,
  deleteAdminArtist,
  getAdminArtist,
  updateAdminArtist,
} from '../../src/modules/admin/admin-artist.service';
import { followArtist } from '../../src/modules/artists/artist.service';
import {
  mergeSourceData,
  refreshExistingArtist,
  type MergedArtistData,
} from '../../src/modules/artists/ingestion.service';
import { ConflictError } from '../../src/utils/errors';
import { pgErrorCode } from '../../src/utils/pg-error';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). The unit tests see the locks and
// the SET list only as recorded calls; these run them. Every row is tagged with a random UUID under
// the NAME_PREFIX and deleted afterwards.

const NAME_PREFIX = 'realdb-aa-';
const userIds: string[] = [];
const genreIds: string[] = [];
const artistIds: string[] = [];

const tagged = (label: string) => `${NAME_PREFIX}${label}-${randomUUID()}`;
const noop = () => undefined;
// dedup/lock.ts keeps this key private; it must match DEDUP_LOCK_KEY there. A single bigint key below
// 2^32 shows in pg_locks as classid 0 (high 32 bits), objid (low 32 bits), objsubid 1.
const DEDUP_LOCK_KEY = 7_331_001;

async function makeUser(role: 'USER' | 'ADMIN'): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(users)
    .values({ email: `realdb-${tag}@example.test`, displayName: `realdb-user-${tag}`, role })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert returned no row');
  userIds.push(row.id);
  return row.id;
}

/** createAdminArtist, remembering the id so cleanup does not depend on the artist's name. */
async function createTracked(
  ...args: Parameters<typeof createAdminArtist>
): Promise<Awaited<ReturnType<typeof createAdminArtist>>> {
  const created = await createAdminArtist(...args);
  artistIds.push(created.id);
  return created;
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

/** An artist the pipeline would have made: not admin-owned, no provenance. */
async function makePipelineArtist(): Promise<string> {
  const name = tagged('pipeline');
  const [row] = await db
    .insert(artists)
    .values({ name, slug: name, primarySource: 'SPOTIFY' })
    .returning({ id: artists.id });
  if (!row) throw new Error('artist insert returned no row');
  return row.id;
}

async function makeEvent(): Promise<string> {
  const title = tagged('event');
  const [row] = await db
    .insert(events)
    .values({
      title,
      slug: title,
      startsAt: new Date('2030-01-01T00:00:00Z'),
      primarySource: 'ADMIN',
    })
    .returning({ id: events.id });
  if (!row) throw new Error('event insert returned no row');
  return row.id;
}

const spotifyIdFor = () => randomUUID().replace(/-/g, '').slice(0, 22);

async function artistRow(id: string) {
  const [row] = await db.select().from(artists).where(eq(artists.id, id));
  if (!row) throw new Error('artist vanished');
  return row;
}

async function artistExists(id: string): Promise<boolean> {
  const rows = await db.select({ id: artists.id }).from(artists).where(eq(artists.id, id));
  return rows.length > 0;
}

async function linkedGenres(artistId: string): Promise<string[]> {
  const rows = await db
    .select({ genreId: artistGenres.genreId })
    .from(artistGenres)
    .where(eq(artistGenres.artistId, artistId));
  return rows.map((r) => r.genreId);
}

function mergedFor(spotifyId: string): MergedArtistData {
  return mergeSourceData(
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
}

/** Rejects if the promise has not settled within ms, so a failed test cannot hang on a gate. */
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

/** Polls (bounded at 5 s) until the query returns a count of at least `count`. */
async function pollCount(text: string, params: unknown[], count: number, label: string) {
  const deadline = Date.now() + 5000;
  for (;;) {
    const { rows } = await pool.query<{ n: number }>(text, params);
    if ((rows[0]?.n ?? 0) >= count) return;
    if (Date.now() > deadline) throw new Error(`${label}: never reached ${count}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

const waitForBlocked = (count: number) =>
  pollCount(
    'SELECT count(*)::int AS n FROM pg_stat_activity ' +
      'WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0',
    [],
    count,
    'blocked backends',
  );

/** Waits until some backend is blocked directly by the transaction on connection `pid`. */
const waitForWaiterOn = (pid: number) =>
  pollCount(
    'SELECT count(*)::int AS n FROM pg_stat_activity ' +
      'WHERE datname = current_database() AND $1 = ANY(pg_blocking_pids(pid))',
    [pid],
    1,
    `waiter on backend ${pid}`,
  );

/** Waits until a backend is queued on a session or transaction advisory lock (the dedup lock). */
const waitForAdvisoryWaiter = () =>
  pollCount(
    'SELECT count(*)::int AS n FROM pg_locks ' +
      "WHERE locktype = 'advisory' AND NOT granted " +
      'AND database = (SELECT oid FROM pg_database WHERE datname = current_database()) ' +
      'AND classid = 0 AND objid = $1 AND objsubid = 1',
    [DEDUP_LOCK_KEY],
    1,
    'advisory lock waiter',
  );

/** A raw transaction on its own connection, with a lock_timeout hang guard. */
async function openTx() {
  const client = await pool.connect();
  let done = false;
  const finish = async (statement: 'COMMIT' | 'ROLLBACK') => {
    if (done) return;
    done = true;
    try {
      await client.query(statement);
    } catch (err) {
      await client.query('ROLLBACK').catch(noop);
      throw err;
    } finally {
      client.release(true);
    }
  };
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '8s'"); // hang guard
    const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    return {
      client,
      pid: rows[0]!.pid,
      commit: () => finish('COMMIT'),
      abandon: () => finish('ROLLBACK').catch(noop),
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(noop);
    client.release(true);
    throw err;
  }
}

/** Holds FOR UPDATE on a users row, so an audit insert naming that admin queues behind it. */
async function holdUserLock(userId: string) {
  const tx = await openTx();
  try {
    await tx.client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);
  } catch (err) {
    await tx.abandon();
    throw err;
  }
  return tx;
}

/** Takes a row lock on the artist from a second connection; throws if it cannot within 2 s. */
async function probeArtistLock(artistId: string, mode: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '2s'"); // hang guard
    await client.query(`SELECT id FROM artists WHERE id = $1 FOR ${mode}`, [artistId]);
  } finally {
    await client.query('ROLLBACK').catch(noop);
    client.release(true);
  }
}

afterEach(async () => {
  const artistRows = await db
    .select({ id: artists.id })
    .from(artists)
    .where(or(like(artists.name, `${NAME_PREFIX}%`), like(artists.slug, `${NAME_PREFIX}%`)));
  const artistIdList = [...new Set([...artistRows.map((r) => r.id), ...artistIds.splice(0)])];
  const adminIdList = userIds.splice(0);

  // Audit rows go before the users they name.
  const auditScope = [
    ...(adminIdList.length > 0 ? [inArray(adminAuditLog.adminId, adminIdList)] : []),
    ...(artistIdList.length > 0 ? [inArray(adminAuditLog.targetId, artistIdList)] : []),
  ];
  if (auditScope.length > 0) await db.delete(adminAuditLog).where(or(...auditScope));
  // event_artists cascades with the event and with the artist.
  await db.delete(events).where(like(events.title, `${NAME_PREFIX}%`));
  if (artistIdList.length > 0) await db.delete(artists).where(inArray(artists.id, artistIdList));
  const genreIdList = genreIds.splice(0);
  if (genreIdList.length > 0) await db.delete(genres).where(inArray(genres.id, genreIdList));
  if (adminIdList.length > 0) await db.delete(users).where(inArray(users.id, adminIdList));
});

afterAll(async () => {
  await pool.end();
});

describe('create, then refresh', () => {
  it('keeps what the admin supplied, fills the rest from the source, and unlock hands bio back', async () => {
    const admin = await makeUser('ADMIN');
    const adminGenre = await makeGenre();
    const sourceGenre = await makeGenre();
    const spotifyId = spotifyIdFor();
    const name = tagged('create');

    const created = await createTracked(admin, {
      name,
      bio: 'admin bio',
      spotifyId,
      genreIds: [adminGenre],
    });
    expect(created).toMatchObject({ primarySource: 'ADMIN', confidence: 'ADMIN_VERIFIED' });
    expect([...created.lockedFields].sort()).toEqual(['bio', 'genres', 'name']);

    const result = await db.transaction((tx) =>
      refreshExistingArtist(tx, spotifyId, mergedFor(spotifyId), [sourceGenre], ['SPOTIFY']),
    );

    expect([...(result.skippedLocked ?? [])].sort()).toEqual(['bio', 'name']);
    const row = await artistRow(created.id);
    expect(row.name).toBe(name);
    expect(row.bio).toBe('admin bio');
    expect(await linkedGenres(created.id)).toEqual([adminGenre]);
    expect(row.imageUrl).toBe('https://img/new.jpg');
    expect(row.spotifyUrl).toBe('https://open.spotify.com/artist/x');
    expect(row.fieldProvenance).toMatchObject({
      name: 'ADMIN',
      bio: 'ADMIN',
      genres: 'ADMIN',
      imageUrl: 'SPOTIFY',
      spotifyUrl: 'SPOTIFY',
    });
    expect(row.primarySource).toBe('ADMIN');
    expect(row.confidence).toBe('ADMIN_VERIFIED');

    const loaded = await getAdminArtist(created.id);
    await updateAdminArtist(admin, created.id, {
      expectedUpdatedAt: loaded.updatedAt,
      unlockFields: ['bio'],
    });
    await db.transaction((tx) =>
      refreshExistingArtist(tx, spotifyId, mergedFor(spotifyId), [sourceGenre], ['SPOTIFY']),
    );

    const after = await artistRow(created.id);
    expect(after.bio).toBe('new bio');
    expect(after.name).toBe(name);
    expect(after.fieldProvenance).toMatchObject({ name: 'ADMIN', bio: 'LASTFM' });
  });
});

describe('stale check at microsecond precision', () => {
  it('rejects a version one microsecond old, accepts a token from a real read, and tolerates a millisecond token', async () => {
    const admin = await makeUser('ADMIN');
    const { id } = await createTracked(admin, { name: tagged('stale') });

    // Pin a known sub-millisecond value. The updated_at trigger skips an update that changes nothing
    // but updated_at, so these direct writes stick.
    await pool.query(
      "UPDATE artists SET updated_at = '2026-01-01T00:00:00.123456Z' WHERE id = $1",
      [id],
    );
    const loaded = await getAdminArtist(id);
    expect(loaded.updatedAt).toBe('2026-01-01T00:00:00.123456Z');

    // Another writer, inside the same millisecond.
    await pool.query(
      "UPDATE artists SET updated_at = updated_at + interval '1 microsecond' WHERE id = $1",
      [id],
    );
    const stale = await updateAdminArtist(admin, id, {
      expectedUpdatedAt: loaded.updatedAt,
      bio: 'from a stale form',
    }).catch((e: unknown) => e);
    expect(stale).toBeInstanceOf(ConflictError);
    expect((stale as ConflictError).details).toEqual({
      reason: 'STALE',
      updatedAt: '2026-01-01T00:00:00.123457Z',
    });
    expect((await artistRow(id)).bio).toBeNull();

    // The token from a fresh read is the exact stored value.
    const fresh = await getAdminArtist(id);
    const saved = await updateAdminArtist(admin, id, {
      expectedUpdatedAt: fresh.updatedAt,
      bio: 'fresh',
    });
    expect(saved.bio).toBe('fresh');
    expect(saved.updatedAt).not.toBe(fresh.updatedAt);

    // A client that rounded the token through a JS Date sends milliseconds; that must not read as STALE.
    await pool.query(
      "UPDATE artists SET updated_at = '2026-01-01T00:00:00.123456Z' WHERE id = $1",
      [id],
    );
    const viaDate = new Date((await getAdminArtist(id)).updatedAt).toISOString();
    expect(viaDate).toBe('2026-01-01T00:00:00.123Z');
    const tolerated = await updateAdminArtist(admin, id, {
      expectedUpdatedAt: viaDate,
      bio: 'via date',
    });
    expect(tolerated.bio).toBe('via date');
  });
});

describe('edit against a refresh on the same artist', () => {
  it('an open edit holds the row: the refresh queues behind it, then leaves the edited bio alone', async () => {
    const admin = await makeUser('ADMIN');
    const spotifyId = spotifyIdFor();
    const { id } = await createTracked(admin, { name: tagged('patch-first'), spotifyId });
    const loaded = await getAdminArtist(id);

    const holder = await holdUserLock(admin); // parks the edit at its audit insert, row already locked
    let edit: Promise<unknown> | undefined;
    let refresh: Promise<unknown> | undefined;
    try {
      edit = updateAdminArtist(admin, id, {
        expectedUpdatedAt: loaded.updatedAt,
        bio: 'admin bio',
      });
      edit.catch(noop);
      await waitForWaiterOn(holder.pid);
      refresh = db.transaction((tx) =>
        refreshExistingArtist(tx, spotifyId, mergedFor(spotifyId), [], ['SPOTIFY']),
      );
      refresh.catch(noop);
      await waitForBlocked(2); // the edit on the users row, the refresh on the artist row
      await holder.commit();
      await within(Promise.all([edit, refresh]), 10_000, 'edit and refresh');
    } finally {
      await holder.abandon();
      await Promise.allSettled([edit, refresh]);
    }

    const row = await artistRow(id);
    expect(row.bio).toBe('admin bio');
    expect(row.fieldProvenance).toMatchObject({ bio: 'ADMIN', imageUrl: 'SPOTIFY' });
    expect(row.imageUrl).toBe('https://img/new.jpg');
  });

  it('an open refresh holds the row: an edit loaded before it waits, then gets STALE and writes nothing', async () => {
    const admin = await makeUser('ADMIN');
    const spotifyId = spotifyIdFor();
    const { id } = await createTracked(admin, { name: tagged('refresh-first'), spotifyId });
    const loaded = await getAdminArtist(id);

    let locked!: () => void;
    const hasLock = new Promise<void>((resolve) => (locked = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const refresh = db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '8s'`); // hang guard
      await refreshExistingArtist(tx, spotifyId, mergedFor(spotifyId), [], ['SPOTIFY']);
      locked();
      await within(gate, 10_000, 'gate');
    });
    refresh.catch(noop);

    let edit: Promise<unknown> | undefined;
    try {
      await within(hasLock, 5000, 'refresh lock');
      edit = updateAdminArtist(admin, id, {
        expectedUpdatedAt: loaded.updatedAt,
        bio: 'admin bio',
      });
      edit.catch(noop);
      await waitForBlocked(1);
    } finally {
      release();
      await Promise.allSettled([refresh, edit]);
    }

    await within(refresh, 10_000, 'refresh');
    const err = await within(edit!, 10_000, 'edit').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toMatchObject({ reason: 'STALE' });
    const row = await artistRow(id);
    expect(row.bio).toBe('new bio'); // the refresh's value, not the edit's
    expect(row.fieldProvenance).toMatchObject({ bio: 'LASTFM' });
  });
});

describe('an open edit and pipeline foreign-key inserts', () => {
  it('a bio-only edit still lets FOR KEY SHARE through', async () => {
    const admin = await makeUser('ADMIN');
    const { id } = await createTracked(admin, { name: tagged('keyshare') });
    const loaded = await getAdminArtist(id);

    const holder = await holdUserLock(admin); // parks the edit after its UPDATE, row lock still held
    let edit: Promise<unknown> | undefined;
    try {
      edit = updateAdminArtist(admin, id, { expectedUpdatedAt: loaded.updatedAt, bio: 'edited' });
      edit.catch(noop);
      await waitForWaiterOn(holder.pid);

      // What an event_artists insert's FK check takes. It must not wait for the edit.
      await probeArtistLock(id, 'KEY SHARE');
      // Control: the edit really does hold the row, so a stronger lock is refused.
      const refused = await probeArtistLock(id, 'NO KEY UPDATE NOWAIT').catch((e: unknown) => e);
      expect(pgErrorCode(refused)).toBe('55P03');
    } finally {
      await holder.commit().catch(noop);
      await Promise.allSettled([edit]);
    }
    await within(edit!, 10_000, 'edit');
    expect((await artistRow(id)).bio).toBe('edited');
  });

  it('a body that resends the stored slug takes FOR UPDATE in its locked read, and still changes nothing but the bio', async () => {
    const admin = await makeUser('ADMIN');
    const genre = await makeGenre();
    const { id, slug } = await createTracked(admin, { name: tagged('resend') });
    const loaded = await getAdminArtist(id);

    // Parks the edit in its genre check, after the locked read and before any write.
    const locker = await openTx();
    let edit: Promise<unknown> | undefined;
    try {
      await locker.client.query('LOCK TABLE genres IN ACCESS EXCLUSIVE MODE');
      edit = updateAdminArtist(admin, id, {
        expectedUpdatedAt: loaded.updatedAt,
        slug,
        bio: 'edited',
        genreIds: [genre],
      });
      edit.catch(noop);
      await waitForWaiterOn(locker.pid);

      const refused = await probeArtistLock(id, 'KEY SHARE NOWAIT').catch((e: unknown) => e);
      expect(pgErrorCode(refused)).toBe('55P03');
      await locker.commit();
      await within(edit, 10_000, 'edit');
    } finally {
      await locker.abandon();
      await Promise.allSettled([edit]);
    }

    const row = await artistRow(id);
    expect(row.slug).toBe(slug);
    expect(row.bio).toBe('edited');
    // createTracked also writes a create_artist row for this artist, so pick the edit's row explicitly.
    const audit = (
      await db.select().from(adminAuditLog).where(eq(adminAuditLog.targetId, id))
    ).find((r) => r.action === 'update_artist');
    expect(audit?.action).toBe('update_artist');
    const changes = (audit?.details as { changes: Record<string, unknown> }).changes;
    expect(Object.keys(changes).sort()).toEqual(['bio', 'genres']);
  });
});

describe('an edit that changes a unique column, against a follow', () => {
  const newValues: Array<[string, () => string]> = [
    ['musicbrainzId', () => randomUUID()],
    ['spotifyId', spotifyIdFor],
    ['slug', () => tagged('newslug').toLowerCase()],
  ];

  it.each(newValues)(
    'changing %s while a follow is in flight completes both, with no deadlock',
    async (field, makeValue) => {
      const admin = await makeUser('ADMIN');
      const follower = await makeUser('USER');
      const genre = await makeGenre();
      const { id } = await createTracked(admin, { name: tagged('follow') });
      const loaded = await getAdminArtist(id);
      const value = makeValue();

      // Parks the edit in its genre check, after it has locked the artist row.
      const locker = await openTx();
      let edit: Promise<unknown> | undefined;
      let follow: Promise<unknown> | undefined;
      try {
        await locker.client.query('LOCK TABLE genres IN ACCESS EXCLUSIVE MODE');
        edit = updateAdminArtist(admin, id, {
          expectedUpdatedAt: loaded.updatedAt,
          [field]: value,
          genreIds: [genre],
        });
        edit.catch(noop);
        await waitForWaiterOn(locker.pid);
        follow = followArtist(follower, id);
        follow.catch(noop);
        await waitForBlocked(2); // the edit on the genres lock, the follow on the artist row
        await locker.commit();
        await within(Promise.all([edit, follow]), 10_000, 'edit and follow');
      } finally {
        await locker.abandon();
        await Promise.allSettled([edit, follow]);
      }

      const row = await artistRow(id);
      expect(row[field as 'slug' | 'spotifyId' | 'musicbrainzId']).toBe(value);
      expect(row.followerCount).toBe(1);
    },
  );

  it('an edit queued behind a FOR KEY SHARE holder lets that holder follow the artist without waiting on it', async () => {
    const admin = await makeUser('ADMIN');
    const follower = await makeUser('USER');
    const { id } = await createTracked(admin, { name: tagged('holder') });
    const loaded = await getAdminArtist(id);
    const mbid = randomUUID();

    const holder = await openTx();
    let edit: Promise<unknown> | undefined;
    try {
      await holder.client.query('SELECT id FROM artists WHERE id = $1 FOR KEY SHARE', [id]);
      edit = updateAdminArtist(admin, id, {
        expectedUpdatedAt: loaded.updatedAt,
        musicbrainzId: mbid,
      });
      edit.catch(noop);
      await waitForWaiterOn(holder.pid);

      await within(
        holder.client.query(
          'INSERT INTO user_artist_follows (user_id, artist_id) VALUES ($1, $2)',
          [follower, id],
        ),
        3000,
        'follow insert behind the queued edit',
      );
      await holder.commit();
      await within(edit, 10_000, 'edit');
    } finally {
      await holder.abandon();
      await Promise.allSettled([edit]);
    }

    const row = await artistRow(id);
    expect(row.musicbrainzId).toBe(mbid);
    expect(row.followerCount).toBe(1);
  });
});

describe('delete against a racing event_artists insert', () => {
  it('waits for an in-flight insert before counting, then refuses with the count and keeps the lineup', async () => {
    const admin = await makeUser('ADMIN');
    const artistId = await makePipelineArtist();
    const eventId = await makeEvent();

    // An insert that has passed its FK check (so holds KEY SHARE on the artist) but not committed.
    const inserter = await openTx();
    let del: Promise<unknown> | undefined;
    try {
      await inserter.client.query(
        'INSERT INTO event_artists (event_id, artist_id) VALUES ($1, $2)',
        [eventId, artistId],
      );
      del = deleteAdminArtist(admin, artistId);
      del.catch(noop);
      await waitForWaiterOn(inserter.pid);
      await inserter.commit();
      await within(del.catch(noop), 10_000, 'delete');
    } finally {
      await inserter.abandon();
      await Promise.allSettled([del]);
    }

    const err = await del!.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ eventCount: 1, followerCount: 0 });
    expect(await artistExists(artistId)).toBe(true);
    const lineup = await db.select().from(eventArtists).where(eq(eventArtists.artistId, artistId));
    expect(lineup).toHaveLength(1);
  });

  it('an insert that arrives while the delete is open waits, then fails its FK check: no orphan, no 500', async () => {
    const admin = await makeUser('ADMIN');
    const artistId = await makePipelineArtist();
    const eventId = await makeEvent();

    const holder = await holdUserLock(admin); // parks the delete at its audit insert, artist row locked
    let del: Promise<unknown> | undefined;
    let insert: Promise<unknown> | undefined;
    const racer = await openTx();
    try {
      del = deleteAdminArtist(admin, artistId);
      del.catch(noop);
      await waitForWaiterOn(holder.pid);
      insert = racer.client.query(
        'INSERT INTO event_artists (event_id, artist_id) VALUES ($1, $2)',
        [eventId, artistId],
      );
      insert.catch(noop);
      await waitForBlocked(2); // the delete on the users row, the insert on the artist row
      await holder.commit();
      await within(del, 10_000, 'delete');
    } finally {
      await holder.abandon();
      await Promise.allSettled([del, insert]);
      await racer.abandon();
    }

    const insertErr = await insert!.catch((e: unknown) => e);
    expect(pgErrorCode(insertErr)).toBe('23503'); // FK violation, not a deadlock or a stripped lineup
    expect(await artistExists(artistId)).toBe(false);
    const lineup = await db.select().from(eventArtists).where(eq(eventArtists.eventId, eventId));
    expect(lineup).toHaveLength(0);
  });
});

describe('create racing a slug collision', () => {
  it('two creates with one slug: the second queues on the dedup lock, then gets a 409 naming the slug', async () => {
    const adminA = await makeUser('ADMIN');
    const adminB = await makeUser('ADMIN');
    const slug = tagged('slug').toLowerCase();

    const holder = await holdUserLock(adminA); // parks the first create at its audit insert
    let first: Promise<{ id: string }> | undefined;
    let second: Promise<unknown> | undefined;
    try {
      first = createTracked(adminA, { name: tagged('first'), slug });
      first.catch(noop);
      await waitForWaiterOn(holder.pid);
      second = createTracked(adminB, { name: tagged('second'), slug });
      second.catch(noop);
      await waitForAdvisoryWaiter();
      await holder.commit();
      await within(Promise.allSettled([first, second]), 10_000, 'creates');
    } finally {
      await holder.abandon();
      await Promise.allSettled([first, second]);
    }

    const winner = await first!;
    const err = await second!.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ field: 'slug', artistId: winner.id });
  });

  it('a clash with a writer that does not take the dedup lock surfaces as a 409 from the unique violation', async () => {
    const admin = await makeUser('ADMIN');
    const slug = tagged('slug').toLowerCase();

    // An uncommitted insert, like ingestion's, that the pre-check cannot see.
    const other = await openTx();
    let create: Promise<unknown> | undefined;
    try {
      await other.client.query(
        "INSERT INTO artists (name, slug, primary_source) VALUES ($1, $2, 'SPOTIFY')",
        [tagged('other'), slug],
      );
      create = createTracked(admin, { name: tagged('mine'), slug });
      create.catch(noop);
      await waitForWaiterOn(other.pid); // waiting on the unique index entry
      await other.commit();
      await within(create.catch(noop), 10_000, 'create');
    } finally {
      await other.abandon();
      await Promise.allSettled([create]);
    }

    const err = await create!.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ field: 'slug' }); // no artistId: not the pre-check
  });
});
