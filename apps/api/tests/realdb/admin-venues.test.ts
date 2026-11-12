import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { eq, inArray, like, or } from 'drizzle-orm';
import { config } from '../../src/config/index';
import { db, pool } from '../../src/db/client';
import { adminAuditLog } from '../../src/db/schema/admin';
import { events } from '../../src/db/schema/events';
import { communitySubmissions } from '../../src/db/schema/submissions';
import { users } from '../../src/db/schema/users';
import { venues } from '../../src/db/schema/venues';
import { updateAdminEvent } from '../../src/modules/admin/admin-event.service';
import {
  createAdminVenue,
  deleteAdminVenue,
  getAdminVenue,
  updateAdminVenue,
} from '../../src/modules/admin/admin-venue.service';
import type { CreateAdminVenueInput } from '../../src/modules/admin/admin-venue.validation';
import { createSubmission } from '../../src/modules/submissions/submission.service';
import { ConflictError, ValidationError } from '../../src/utils/errors';
import { pgErrorCode } from '../../src/utils/pg-error';

// Real Postgres, migrations applied (see vitest.realdb.config.ts). The unit tests see the locks and
// the SET list only as recorded calls; these run them. Every row is tagged with a random UUID under
// the NAME_PREFIX and deleted afterwards.

const NAME_PREFIX = 'realdb-av-';
const userIds: string[] = [];
const venueIds: string[] = [];

const tagged = (label: string) => `${NAME_PREFIX}${label}-${randomUUID()}`;
const noop = () => undefined;
// dedup/lock.ts keeps this key private; it must match DEDUP_LOCK_KEY there. A single bigint key below
// 2^32 shows in pg_locks as classid 0 (high 32 bits), objid (low 32 bits), objsubid 1.
const DEDUP_LOCK_KEY = 7_331_001;

async function makeUser(role: 'USER' | 'PROMOTER' | 'ADMIN'): Promise<string> {
  const tag = randomUUID();
  const [row] = await db
    .insert(users)
    .values({
      email: `realdb-${tag}@example.test`,
      displayName: `realdb-user-${tag}`,
      role,
      ...(role === 'PROMOTER' ? { roleChangedAt: new Date(Date.now() - 30 * 86_400_000) } : {}),
    })
    .returning({ id: users.id });
  if (!row) throw new Error('user insert returned no row');
  userIds.push(row.id);
  return row.id;
}

/** A vetted promoter: the configured number of admin-approved submissions since the promotion. */
async function makeVettedPromoter(reviewer: string): Promise<string> {
  const threshold = config.submissions.promoterAutoPublishAfter;
  if (threshold < 1) throw new Error('these tests need PROMOTER_AUTO_PUBLISH_AFTER >= 1');
  const promoter = await makeUser('PROMOTER');
  await db.insert(communitySubmissions).values(
    Array.from({ length: threshold }, () => ({
      submitterId: promoter,
      eventTitle: tagged('seed'),
      eventStartsAt: new Date('2030-01-01T00:00:00Z'),
      status: 'APPROVED' as const,
      reviewedBy: reviewer,
      createdAt: new Date(Date.now() - 10 * 86_400_000),
    })),
  );
  return promoter;
}

/** createAdminVenue, remembering the id so cleanup does not depend on the venue's name. */
async function createTracked(
  ...args: Parameters<typeof createAdminVenue>
): Promise<Awaited<ReturnType<typeof createAdminVenue>>> {
  const created = await createAdminVenue(...args);
  venueIds.push(created.id);
  return created;
}

/** A venue created directly, with a name and city no other test row shares. */
async function makeVenue(admin: string, extra: Partial<CreateAdminVenueInput> = {}) {
  return createTracked(admin, {
    name: tagged('venue'),
    city: tagged('city'),
    ...extra,
  });
}

interface EventSeed {
  venueId: string | null;
  timezone?: string;
  primarySource?: 'ADMIN' | 'TICKETMASTER';
  confidence?: 'ADMIN_VERIFIED' | 'TRUSTED_SOURCE';
  fieldProvenance?: Record<string, string>;
}

async function makeEvent(seed: EventSeed): Promise<string> {
  const title = tagged('event');
  const [row] = await db
    .insert(events)
    .values({
      title,
      slug: title,
      startsAt: new Date('2030-01-01T00:00:00Z'),
      venueId: seed.venueId,
      timezone: seed.timezone ?? 'America/New_York',
      primarySource: seed.primarySource ?? 'TICKETMASTER',
      confidence: seed.confidence ?? 'TRUSTED_SOURCE',
      fieldProvenance: seed.fieldProvenance ?? {},
    })
    .returning({ id: events.id });
  if (!row) throw new Error('event insert returned no row');
  return row.id;
}

async function eventRow(id: string) {
  const [row] = await db.select().from(events).where(eq(events.id, id));
  if (!row) throw new Error('event vanished');
  return row;
}

async function venueRow(id: string) {
  const [row] = await db.select().from(venues).where(eq(venues.id, id));
  if (!row) throw new Error('venue vanished');
  return row;
}

async function venueExists(id: string): Promise<boolean> {
  const rows = await db.select({ id: venues.id }).from(venues).where(eq(venues.id, id));
  return rows.length > 0;
}

/** The audit row for one action on one target; a create row for the same venue is not "the first row". */
async function auditFor(targetId: string, action: string) {
  const rows = await db.select().from(adminAuditLog).where(eq(adminAuditLog.targetId, targetId));
  return rows.find((row) => row.action === action);
}

/**
 * Pins updated_at to a known value. venues' updated_at trigger overwrites it on every UPDATE, so the
 * trigger is switched off for this one transaction only; no other session ever sees it off.
 */
async function pinUpdatedAt(venueId: string, iso: string, addMicros = 0): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('ALTER TABLE venues DISABLE TRIGGER trg_venues_updated_at');
    await client.query(
      `UPDATE venues SET updated_at = $2::timestamptz + make_interval(secs => $3 / 1000000.0) WHERE id = $1`,
      [venueId, iso, addMicros],
    );
    await client.query('ALTER TABLE venues ENABLE TRIGGER trg_venues_updated_at');
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(noop);
    throw err;
  } finally {
    client.release(true);
  }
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

/** Waits until a backend is queued on an advisory lock (the dedup lock). */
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

/** Takes a row lock on the venue from a second connection; throws if it cannot within 2 s. */
async function probeVenueLock(venueId: string, mode: string): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '2s'"); // hang guard
    await client.query(`SELECT id FROM venues WHERE id = $1 FOR ${mode}`, [venueId]);
  } finally {
    await client.query('ROLLBACK').catch(noop);
    client.release(true);
  }
}

const insertEventSql =
  "INSERT INTO events (title, slug, starts_at, primary_source, venue_id) VALUES ($1, $1, '2030-01-01T00:00:00Z', 'ADMIN', $2)";

afterEach(async () => {
  const venueRows = await db
    .select({ id: venues.id })
    .from(venues)
    .where(
      or(
        like(venues.name, `${NAME_PREFIX}%`),
        like(venues.slug, `${NAME_PREFIX}%`),
        like(venues.city, `${NAME_PREFIX}%`),
      ),
    );
  const venueIdList = [...new Set([...venueRows.map((r) => r.id), ...venueIds.splice(0)])];
  const adminIdList = userIds.splice(0);

  // Audit rows go before the users they name.
  const auditScope = [
    ...(adminIdList.length > 0 ? [inArray(adminAuditLog.adminId, adminIdList)] : []),
    ...(venueIdList.length > 0 ? [inArray(adminAuditLog.targetId, venueIdList)] : []),
  ];
  if (auditScope.length > 0) await db.delete(adminAuditLog).where(or(...auditScope));
  if (adminIdList.length > 0) {
    await db
      .delete(communitySubmissions)
      .where(inArray(communitySubmissions.submitterId, adminIdList));
  }
  await db.delete(events).where(like(events.title, `${NAME_PREFIX}%`));
  if (venueIdList.length > 0) await db.delete(venues).where(inArray(venues.id, venueIdList));
  if (adminIdList.length > 0) await db.delete(users).where(inArray(users.id, adminIdList));
});

afterAll(async () => {
  await pool.end();
});

describe('stale check at microsecond precision', () => {
  it('rejects a version one microsecond old, accepts a token from a real read, and tolerates a millisecond token', async () => {
    const admin = await makeUser('ADMIN');
    const { id } = await makeVenue(admin);

    await pinUpdatedAt(id, '2026-01-01T00:00:00.123456Z');
    const loaded = await getAdminVenue(id);
    expect(loaded.updatedAt).toBe('2026-01-01T00:00:00.123456Z');

    // Another writer, inside the same millisecond.
    await pinUpdatedAt(id, '2026-01-01T00:00:00.123456Z', 1);
    const stale = await updateAdminVenue(admin, id, {
      expectedUpdatedAt: loaded.updatedAt,
      address: 'from a stale form',
    }).catch((e: unknown) => e);
    expect(stale).toBeInstanceOf(ConflictError);
    expect((stale as ConflictError).details).toEqual({
      reason: 'STALE',
      updatedAt: '2026-01-01T00:00:00.123457Z',
    });
    expect((await venueRow(id)).address).toBeNull();

    // The token from a fresh read is the exact stored value.
    const fresh = await getAdminVenue(id);
    const saved = await updateAdminVenue(admin, id, {
      expectedUpdatedAt: fresh.updatedAt,
      address: 'fresh',
    });
    expect(saved.address).toBe('fresh');
    expect(saved.updatedAt).not.toBe(fresh.updatedAt);

    // A client that rounded the token through a JS Date sends milliseconds; that must not read as STALE.
    await pinUpdatedAt(id, '2026-01-01T00:00:00.123456Z');
    const viaDate = new Date((await getAdminVenue(id)).updatedAt).toISOString();
    expect(viaDate).toBe('2026-01-01T00:00:00.123Z');
    const tolerated = await updateAdminVenue(admin, id, {
      expectedUpdatedAt: viaDate,
      address: 'via date',
    });
    expect(tolerated.address).toBe('via date');
  });
});

describe('the row lock an edit holds', () => {
  it('a body that resends the stored slug takes FOR UPDATE in its locked read: KEY SHARE NOWAIT is refused, and only the address changes', async () => {
    const admin = await makeUser('ADMIN');
    const { id, slug } = await makeVenue(admin);
    const loaded = await getAdminVenue(id);

    const holder = await holdUserLock(admin); // parks the edit at its audit insert, row already locked
    let edit: Promise<unknown> | undefined;
    try {
      edit = updateAdminVenue(admin, id, {
        expectedUpdatedAt: loaded.updatedAt,
        slug,
        address: 'edited',
      });
      edit.catch(noop);
      await waitForWaiterOn(holder.pid);

      const refused = await probeVenueLock(id, 'KEY SHARE NOWAIT').catch((e: unknown) => e);
      expect(pgErrorCode(refused)).toBe('55P03');
      await holder.commit();
      await within(edit, 10_000, 'edit');
    } finally {
      await holder.abandon();
      await Promise.allSettled([edit]);
    }

    const row = await venueRow(id);
    expect(row.slug).toBe(slug);
    expect(row.address).toBe('edited');
    const audit = await auditFor(id, 'update_venue');
    const changes = (audit?.details as { changes: Record<string, unknown> }).changes;
    expect(Object.keys(changes)).toEqual(['address']);
  });

  it('an edit that does not name the slug leaves FOR KEY SHARE free, and still excludes another editor', async () => {
    const admin = await makeUser('ADMIN');
    const { id } = await makeVenue(admin);
    const loaded = await getAdminVenue(id);

    const holder = await holdUserLock(admin); // parks the edit after its UPDATE, row lock still held
    let edit: Promise<unknown> | undefined;
    try {
      edit = updateAdminVenue(admin, id, {
        expectedUpdatedAt: loaded.updatedAt,
        address: 'edited',
      });
      edit.catch(noop);
      await waitForWaiterOn(holder.pid);

      // What an events.venue_id or community_submissions insert's FK check takes.
      await probeVenueLock(id, 'KEY SHARE');
      // Control: the edit really does hold the row, so a stronger lock is refused.
      const refused = await probeVenueLock(id, 'NO KEY UPDATE NOWAIT').catch((e: unknown) => e);
      expect(pgErrorCode(refused)).toBe('55P03');
    } finally {
      await holder.commit().catch(noop);
      await Promise.allSettled([edit]);
    }
    await within(edit!, 10_000, 'edit');
    expect((await venueRow(id)).address).toBe('edited');
  });

  it('changing the slug while an events insert is in flight completes both with no deadlock', async () => {
    // A guard, not a discriminator: nothing that runs after an events FK check updates venues today,
    // so a lock upgrade would stall here rather than deadlock. It fails if such a trigger appears.
    const admin = await makeUser('ADMIN');
    const { id } = await makeVenue(admin);
    const loaded = await getAdminVenue(id);
    const newSlug = tagged('newslug').toLowerCase();

    const inserter = await openTx();
    let edit: Promise<unknown> | undefined;
    try {
      await inserter.client.query(insertEventSql, [tagged('inflight'), id]); // holds KEY SHARE on the venue
      edit = updateAdminVenue(admin, id, { expectedUpdatedAt: loaded.updatedAt, slug: newSlug });
      edit.catch(noop);
      await waitForWaiterOn(inserter.pid);
      await inserter.commit();
      await within(edit, 10_000, 'edit');
    } finally {
      await inserter.abandon();
      await Promise.allSettled([edit]);
    }

    expect((await venueRow(id)).slug).toBe(newSlug);
  });
});

describe('delete against a racing events.venue_id insert', () => {
  it('waits for an in-flight insert before counting, then refuses with the count and keeps the event attached', async () => {
    const admin = await makeUser('ADMIN');
    const { id } = await makeVenue(admin);

    // An insert that has passed its FK check (so holds KEY SHARE on the venue) but not committed.
    const inserter = await openTx();
    const title = tagged('inflight');
    let del: Promise<unknown> | undefined;
    try {
      await inserter.client.query(insertEventSql, [title, id]);
      del = deleteAdminVenue(admin, id);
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
    expect((err as ConflictError).details).toEqual({ eventCount: 1, submissionCount: 0 });
    expect(await venueExists(id)).toBe(true);
    const [event] = await db.select().from(events).where(eq(events.title, title));
    expect(event?.venueId).toBe(id); // not detached by ON DELETE SET NULL
  });

  it('an insert that arrives while the delete is open waits, then fails its FK check: no orphan, no 500', async () => {
    // A control: the DELETE statement itself also takes the row lock, so this holds without the
    // explicit FOR UPDATE; it pins the outcome the race must have.
    const admin = await makeUser('ADMIN');
    const { id } = await makeVenue(admin);

    const holder = await holdUserLock(admin); // parks the delete at its audit insert, venue row locked
    let del: Promise<unknown> | undefined;
    let insert: Promise<unknown> | undefined;
    const racer = await openTx();
    try {
      del = deleteAdminVenue(admin, id);
      del.catch(noop);
      await waitForWaiterOn(holder.pid);
      insert = racer.client.query(insertEventSql, [tagged('late'), id]);
      insert.catch(noop);
      await waitForBlocked(2); // the delete on the users row, the insert on the venue row
      await holder.commit();
      await within(del, 10_000, 'delete');
    } finally {
      await holder.abandon();
      await Promise.allSettled([del, insert]);
      await racer.abandon();
    }

    const insertErr = await insert!.catch((e: unknown) => e);
    expect(pgErrorCode(insertErr)).toBe('23503'); // FK violation, not a deadlock or a detached event
    expect(await venueExists(id)).toBe(false);
  });

  it('refuses while a community submission points at the venue, counting it', async () => {
    const admin = await makeUser('ADMIN');
    const { id } = await makeVenue(admin);
    await db.insert(communitySubmissions).values({
      submitterId: admin,
      eventTitle: tagged('submission'),
      eventStartsAt: new Date('2030-01-01T00:00:00Z'),
      venueId: id,
    });

    const err = await deleteAdminVenue(admin, id).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect((err as ConflictError).details).toEqual({ eventCount: 0, submissionCount: 1 });
    expect(await venueExists(id)).toBe(true);
  });
});

describe('timezone change cascade', () => {
  it('updates only events that follow their venue, and leaves stamped, admin-ranked and other-venue events alone', async () => {
    const admin = await makeUser('ADMIN');
    const { id } = await makeVenue(admin, { timezone: 'America/New_York' });
    const other = await makeVenue(admin);
    const follows = await makeEvent({ venueId: id });
    const stamped = await makeEvent({ venueId: id, fieldProvenance: { timezone: 'ADMIN' } });
    const adminSourced = await makeEvent({ venueId: id, primarySource: 'ADMIN' });
    const verified = await makeEvent({ venueId: id, confidence: 'ADMIN_VERIFIED' });
    const elsewhere = await makeEvent({ venueId: other.id });
    const loaded = await getAdminVenue(id);

    await updateAdminVenue(admin, id, {
      expectedUpdatedAt: loaded.updatedAt,
      timezone: 'America/Chicago',
    });

    expect((await eventRow(follows)).timezone).toBe('America/Chicago');
    for (const untouched of [stamped, adminSourced, verified, elsewhere]) {
      expect((await eventRow(untouched)).timezone).toBe('America/New_York');
    }
    expect((await eventRow(follows)).fieldProvenance).toEqual({}); // follows, not stamped
    expect((await venueRow(id)).fieldProvenance).toMatchObject({ timezone: 'ADMIN' });
    const audit = await auditFor(id, 'update_venue');
    expect(audit?.details).toMatchObject({ eventTimezonesUpdated: 1 });
  });

  it('waits for a concurrent admin event edit on an affected event, then skips it: no deadlock, both land', async () => {
    const adminVenue = await makeUser('ADMIN');
    const adminEvent = await makeUser('ADMIN');
    const { id } = await makeVenue(adminVenue, { timezone: 'America/New_York' });
    const edited = await makeEvent({ venueId: id });
    const plain = await makeEvent({ venueId: id });
    const venueLoaded = await getAdminVenue(id);
    const editedRow = await eventRow(edited);

    // The event edit stamps its own timezone and parks at its audit insert, event row locked.
    const holder = await holdUserLock(adminEvent);
    let eventEdit: Promise<unknown> | undefined;
    let venueEdit: Promise<unknown> | undefined;
    try {
      eventEdit = updateAdminEvent(adminEvent, edited, {
        expectedUpdatedAt: editedRow.updatedAt,
        timezone: 'Europe/Berlin',
      } as never);
      eventEdit.catch(noop);
      await waitForWaiterOn(holder.pid);
      venueEdit = updateAdminVenue(adminVenue, id, {
        expectedUpdatedAt: venueLoaded.updatedAt,
        timezone: 'America/Chicago',
      });
      venueEdit.catch(noop);
      await waitForBlocked(2); // the event edit on the users row, the cascade on the event row
      await holder.commit();
      await within(Promise.all([eventEdit, venueEdit]), 10_000, 'event edit and venue edit');
    } finally {
      await holder.abandon();
      await Promise.allSettled([eventEdit, venueEdit]);
    }

    const results = await Promise.allSettled([eventEdit!, venueEdit!]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']); // neither is a 40P01
    expect((await eventRow(edited)).timezone).toBe('Europe/Berlin'); // the admin's stamp wins
    expect((await eventRow(plain)).timezone).toBe('America/Chicago');
    expect((await venueRow(id)).timezone).toBe('America/Chicago');
  });
});

describe('duplicate venue check through the dedup matcher', () => {
  it('409s a near-duplicate name in the same city with the match and its similarity, and confirmDuplicate proceeds', async () => {
    const admin = await makeUser('ADMIN');
    const city = tagged('city');
    const first = await createTracked(admin, { name: 'Brooklyn Mirage', city });

    const err = await createTracked(admin, { name: 'The Brooklyn Mirage', city }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConflictError);
    const details = (err as ConflictError).details as {
      reason: string;
      matches: Array<{ id: string; similarity: number }>;
    };
    expect(details.reason).toBe('DUPLICATE_VENUE');
    expect(details.matches.map((m) => m.id)).toEqual([first.id]);
    expect(details.matches[0]!.similarity).toBeGreaterThanOrEqual(0.8);

    const confirmed = await createTracked(admin, {
      name: 'The Brooklyn Mirage',
      city,
      confirmDuplicate: true,
    });
    expect(confirmed.id).not.toBe(first.id);
  });

  it('a different city is not a duplicate, and a rename into a near-duplicate is refused', async () => {
    const admin = await makeUser('ADMIN');
    const city = tagged('city');
    await createTracked(admin, { name: 'Brooklyn Mirage', city });
    await createTracked(admin, { name: 'Brooklyn Mirage', city: tagged('elsewhere') });

    const other = await createTracked(admin, { name: tagged('warehouse'), city });
    const err = await updateAdminVenue(admin, other.id, {
      expectedUpdatedAt: other.updatedAt,
      name: 'The Brooklyn Mirage',
    }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConflictError);
    expect(((err as ConflictError).details as { reason: string }).reason).toBe('DUPLICATE_VENUE');
    expect((await venueRow(other.id)).name).toBe(other.name);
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
      first = createTracked(adminA, { name: tagged('first'), city: tagged('city'), slug });
      first.catch(noop);
      await waitForWaiterOn(holder.pid);
      second = createTracked(adminB, { name: tagged('second'), city: tagged('city'), slug });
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
    expect((err as ConflictError).details).toEqual({ field: 'slug', venueId: winner.id });
  });

  it('a clash with a writer that does not take the dedup lock surfaces as a 409 from the unique violation', async () => {
    const admin = await makeUser('ADMIN');
    const slug = tagged('slug').toLowerCase();

    // An uncommitted insert that the pre-check cannot see.
    const other = await openTx();
    let create: Promise<unknown> | undefined;
    try {
      await other.client.query(
        "INSERT INTO venues (name, slug, city, primary_source) VALUES ($1, $2, $3, 'TICKETMASTER')",
        [tagged('other'), slug, tagged('city')],
      );
      create = createTracked(admin, { name: tagged('mine'), city: tagged('city'), slug });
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
    expect((err as ConflictError).details).toEqual({ field: 'slug' }); // no venueId: not the pre-check
  });
});

describe('dedup lock first, before any venue row lock', () => {
  it('a vetted submission on a venue being deleted waits on the dedup lock, not the venue row, then gets the check 400', async () => {
    const admin = await makeUser('ADMIN');
    const promoter = await makeVettedPromoter(admin);
    const { id } = await makeVenue(admin);

    const holder = await holdUserLock(admin); // parks the delete at its audit insert, dedup lock held
    let del: Promise<unknown> | undefined;
    let submission: Promise<unknown> | undefined;
    try {
      del = deleteAdminVenue(admin, id);
      del.catch(noop);
      await waitForWaiterOn(holder.pid);
      submission = createSubmission(promoter, {
        eventTitle: tagged('submission'),
        eventStartsAt: new Date('2030-01-01T00:00:00Z'),
        venueId: id,
        artistNames: [],
      });
      submission.catch(noop);
      await waitForAdvisoryWaiter();
      await holder.commit();
      await within(del, 10_000, 'delete');
      await within(submission.catch(noop), 10_000, 'submission');
    } finally {
      await holder.abandon();
      await Promise.allSettled([del, submission]);
    }

    const err = await submission!.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).details).toEqual({ field: 'venueId' });
    expect(await venueExists(id)).toBe(false);
  });

  it('an event edit moving onto a venue whose slug and timezone are being changed waits on the dedup lock, then gets the new zone', async () => {
    const adminVenue = await makeUser('ADMIN');
    const adminEvent = await makeUser('ADMIN');
    const { id } = await makeVenue(adminVenue, { timezone: 'America/New_York' });
    const event = await makeEvent({ venueId: null });
    const venueLoaded = await getAdminVenue(id);
    const eventLoaded = await eventRow(event);
    const slug = tagged('slug').toLowerCase();

    const holder = await holdUserLock(adminVenue); // parks the patch at its audit insert, venue row FOR UPDATE
    let patch: Promise<unknown> | undefined;
    let edit: Promise<unknown> | undefined;
    try {
      patch = updateAdminVenue(adminVenue, id, {
        expectedUpdatedAt: venueLoaded.updatedAt,
        slug,
        timezone: 'America/Chicago',
      });
      patch.catch(noop);
      await waitForWaiterOn(holder.pid);
      edit = updateAdminEvent(adminEvent, event, {
        expectedUpdatedAt: eventLoaded.updatedAt,
        venueId: id,
      } as never);
      edit.catch(noop);
      await waitForAdvisoryWaiter();
      await holder.commit();
      await within(Promise.all([patch, edit]), 10_000, 'patch and event edit');
    } finally {
      await holder.abandon();
      await Promise.allSettled([patch, edit]);
    }

    const results = await Promise.allSettled([patch!, edit!]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled']);
    const moved = await eventRow(event);
    expect(moved.venueId).toBe(id);
    expect(moved.timezone).toBe('America/Chicago');
    expect((await venueRow(id)).slug).toBe(slug);
  });

  /** True when another session could take the dedup lock right now. */
  async function dedupLockIsFree(): Promise<boolean> {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query<{ got: boolean }>(
        'SELECT pg_try_advisory_xact_lock($1) AS got',
        [DEDUP_LOCK_KEY],
      );
      return rows[0]!.got;
    } finally {
      await client.query('ROLLBACK').catch(noop);
      client.release(true);
    }
  }

  it.each(['edit', 'delete'] as const)(
    'the %s blocked on the venue row already holds the dedup lock',
    async (kind) => {
      const admin = await makeUser('ADMIN');
      const { id } = await makeVenue(admin);
      const loaded = await getAdminVenue(id);

      const sharer = await openTx(); // FOR SHARE conflicts with the edit's and the delete's row lock
      let write: Promise<unknown> | undefined;
      try {
        await sharer.client.query('SELECT id FROM venues WHERE id = $1 FOR SHARE', [id]);
        write =
          kind === 'edit'
            ? updateAdminVenue(admin, id, {
                expectedUpdatedAt: loaded.updatedAt,
                slug: tagged('slug').toLowerCase(),
                timezone: 'America/Chicago',
              })
            : deleteAdminVenue(admin, id);
        write.catch(noop);
        await waitForWaiterOn(sharer.pid);
        expect(await dedupLockIsFree()).toBe(false);
        await sharer.commit();
        await within(write, 10_000, kind);
      } finally {
        await sharer.abandon();
        await Promise.allSettled([write]);
      }
    },
  );
});
