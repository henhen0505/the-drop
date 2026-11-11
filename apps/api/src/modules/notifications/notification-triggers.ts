import { and, eq, inArray, sql } from 'drizzle-orm';
import type { NotificationType } from '@the-drop/types';
import { config } from '../../config';
import { db } from '../../db/client';
import { artists } from '../../db/schema/artists';
import { eventArtists, events } from '../../db/schema/events';
import { notificationPreferences, notifications } from '../../db/schema/notifications';
import { promoterApplications } from '../../db/schema/promoter-applications';
import { communitySubmissions } from '../../db/schema/submissions';
import { users } from '../../db/schema/users';
import { userArtistFollows, userEventStates } from '../../db/schema/user-event-states';
import { dedupKeys, eventLocalDate } from './notification-keys';

// Every interval below is a hardcoded literal (e.g. interval '20 minutes'), never a ${} interpolation:
// a ${} placed inside a quoted SQL string literal becomes a bind placeholder INSIDE the quotes, which
// Postgres cannot parse as part of the literal. Same rule applies in stale-detection.ts / artist-refresh.ts.
const ACTIVE_USER_EVENT_STATES = ['INTERESTED', 'GOING', 'HAVE_TICKET'] as const;

// Bind params per row is 6, so 1,000 rows stays far below the 65,535 limit.
const INSERT_CHUNK_SIZE = 1000;

interface Candidate {
  userId: string;
  type: NotificationType;
  dedupKey: string;
  title: string;
  body: string | null;
  data: Record<string, unknown>;
}

interface PreferenceRow {
  eventTomorrow: boolean;
  eventCancelled: boolean;
  eventRescheduled: boolean;
  artistNewEvent: boolean;
  submissionUpdates: boolean;
}

const DEFAULT_PREFERENCES: PreferenceRow = {
  eventTomorrow: true,
  eventCancelled: true,
  eventRescheduled: true,
  artistNewEvent: true,
  submissionUpdates: true,
};

async function fetchPreferenceMap(userIds: string[]): Promise<Map<string, PreferenceRow>> {
  const map = new Map<string, PreferenceRow>();
  const ids = [...new Set(userIds)];
  if (ids.length === 0) return map;

  for (let i = 0; i < ids.length; i += INSERT_CHUNK_SIZE) {
    const rows = await db
      .select({
        userId: notificationPreferences.userId,
        eventTomorrow: notificationPreferences.eventTomorrow,
        eventCancelled: notificationPreferences.eventCancelled,
        eventRescheduled: notificationPreferences.eventRescheduled,
        artistNewEvent: notificationPreferences.artistNewEvent,
        submissionUpdates: notificationPreferences.submissionUpdates,
      })
      .from(notificationPreferences)
      .where(inArray(notificationPreferences.userId, ids.slice(i, i + INSERT_CHUNK_SIZE)));

    for (const row of rows) {
      map.set(row.userId, {
        eventTomorrow: row.eventTomorrow,
        eventCancelled: row.eventCancelled,
        eventRescheduled: row.eventRescheduled,
        artistNewEvent: row.artistNewEvent,
        submissionUpdates: row.submissionUpdates,
      });
    }
  }
  return map;
}

function preferenceFor(map: Map<string, PreferenceRow>, userId: string): PreferenceRow {
  return map.get(userId) ?? DEFAULT_PREFERENCES;
}

/** Keeps the first candidate per (userId, dedupKey); a repeated key in one INSERT would be skipped anyway. */
function dedupeByKey(candidates: Candidate[]): Candidate[] {
  const byKey = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const key = `${candidate.userId}|${candidate.dedupKey}`;
    if (!byKey.has(key)) byKey.set(key, candidate);
  }
  return [...byKey.values()];
}

async function insertNotifications(candidates: Candidate[]): Promise<number> {
  const deduped = dedupeByKey(candidates);

  // The unique (user_id, dedup_key) index makes this the idempotency check: already-notified rows
  // conflict and are skipped. Chunked to stay under Postgres's 65,535 bind-parameter limit.
  let insertedCount = 0;
  for (let i = 0; i < deduped.length; i += INSERT_CHUNK_SIZE) {
    const inserted = await db
      .insert(notifications)
      .values(
        deduped.slice(i, i + INSERT_CHUNK_SIZE).map((candidate) => ({
          userId: candidate.userId,
          type: candidate.type,
          dedupKey: candidate.dedupKey,
          title: candidate.title,
          body: candidate.body,
          data: candidate.data,
        })),
      )
      .onConflictDoNothing({ target: [notifications.userId, notifications.dedupKey] })
      .returning({ id: notifications.id });
    insertedCount += inserted.length;
  }
  return insertedCount;
}

export async function scanEventTomorrow(): Promise<number> {
  const rows = await db
    .select({
      userId: userEventStates.userId,
      eventId: events.id,
      title: events.title,
      startsAt: events.startsAt,
      timezone: events.timezone,
    })
    .from(userEventStates)
    .innerJoin(events, eq(events.id, userEventStates.eventId))
    .where(
      and(
        inArray(userEventStates.state, ACTIVE_USER_EVENT_STATES),
        eq(events.status, 'PUBLISHED'),
        sql`${events.startsAt} between now() and now() + interval '25 hours'`,
      ),
    );

  const prefs = await fetchPreferenceMap(rows.map((row) => row.userId));
  const candidates: Candidate[] = rows
    .filter((row) => preferenceFor(prefs, row.userId).eventTomorrow)
    .map((row) => {
      // The event-local date, not the UTC one: a 10pm Eastern show starts the next day in UTC.
      // Known and accepted (PT): if an admin changes an event's timezone within 25h of its start and
      // the local date flips, the key changes and a second EVENT_TOMORROW goes out. Rare: zones are
      // set at creation and only an admin fix changes them.
      const eventDate = eventLocalDate(row.startsAt, row.timezone);
      return {
        userId: row.userId,
        ...dedupKeys.EVENT_TOMORROW({
          eventId: row.eventId,
          startsAt: row.startsAt,
          timezone: row.timezone,
        }),
        title: `${row.title} is tomorrow`,
        body: null,
        data: { eventId: row.eventId, eventDate },
      };
    });

  return insertNotifications(candidates);
}

export async function scanEventCancelled(): Promise<number> {
  const rows = await db
    .select({ userId: userEventStates.userId, eventId: events.id, title: events.title })
    .from(events)
    .innerJoin(userEventStates, eq(userEventStates.eventId, events.id))
    .where(
      and(
        eq(events.status, 'CANCELLED'),
        inArray(userEventStates.state, ACTIVE_USER_EVENT_STATES),
        sql`${events.updatedAt} >= now() - interval '20 minutes'`,
      ),
    );

  const prefs = await fetchPreferenceMap(rows.map((row) => row.userId));
  const candidates: Candidate[] = rows
    .filter((row) => preferenceFor(prefs, row.userId).eventCancelled)
    .map((row) => ({
      userId: row.userId,
      ...dedupKeys.EVENT_CANCELLED({ eventId: row.eventId }),
      title: `${row.title} was cancelled`,
      body: null,
      data: { eventId: row.eventId },
    }));

  return insertNotifications(candidates);
}

/**
 * Fires only off a PUBLISHED -> POSTPONED transition. updatedAt bumps on any field edit and the
 * schema stores no prior startsAt value, so a pure timing change on a still-PUBLISHED event cannot
 * be reliably distinguished from any other edit -- accepted gap, not solved this sprint.
 */
export async function scanEventRescheduled(): Promise<number> {
  const rows = await db
    .select({ userId: userEventStates.userId, eventId: events.id, title: events.title })
    .from(events)
    .innerJoin(userEventStates, eq(userEventStates.eventId, events.id))
    .where(
      and(
        eq(events.status, 'POSTPONED'),
        inArray(userEventStates.state, ACTIVE_USER_EVENT_STATES),
        sql`${events.updatedAt} >= now() - interval '20 minutes'`,
      ),
    );

  const prefs = await fetchPreferenceMap(rows.map((row) => row.userId));
  const candidates: Candidate[] = rows
    .filter((row) => preferenceFor(prefs, row.userId).eventRescheduled)
    .map((row) => ({
      userId: row.userId,
      ...dedupKeys.EVENT_RESCHEDULED({ eventId: row.eventId }),
      title: `${row.title} was postponed`,
      body: null,
      data: { eventId: row.eventId },
    }));

  return insertNotifications(candidates);
}

export async function scanArtistNewEvent(): Promise<number> {
  const rows = await db
    .select({
      userId: userArtistFollows.userId,
      eventId: events.id,
      eventTitle: events.title,
      artistId: artists.id,
      artistName: artists.name,
    })
    .from(eventArtists)
    .innerJoin(events, eq(events.id, eventArtists.eventId))
    .innerJoin(artists, eq(artists.id, eventArtists.artistId))
    .innerJoin(userArtistFollows, eq(userArtistFollows.artistId, eventArtists.artistId))
    .where(
      and(
        eq(events.status, 'PUBLISHED'),
        sql`${events.createdAt} >= now() - interval '20 minutes'`,
      ),
    );

  const prefs = await fetchPreferenceMap(rows.map((row) => row.userId));
  const candidates: Candidate[] = rows
    .filter((row) => preferenceFor(prefs, row.userId).artistNewEvent)
    .map((row) => ({
      userId: row.userId,
      ...dedupKeys.ARTIST_NEW_EVENT({ eventId: row.eventId }),
      title: `${row.artistName} just announced ${row.eventTitle}`,
      body: null,
      data: { eventId: row.eventId, artistId: row.artistId },
    }));

  // A user following two artists on one new event yields two join rows with the same key;
  // insertNotifications keeps the first.
  return insertNotifications(candidates);
}

export async function scanSubmissionUpdates(): Promise<number> {
  const rows = await db
    .select({
      userId: communitySubmissions.submitterId,
      submissionId: communitySubmissions.id,
      status: communitySubmissions.status,
      eventTitle: communitySubmissions.eventTitle,
      mergedEventId: communitySubmissions.mergedEventId,
    })
    .from(communitySubmissions)
    .where(
      and(
        inArray(communitySubmissions.status, ['APPROVED', 'REJECTED', 'MERGED']),
        sql`${communitySubmissions.reviewedAt} >= now() - interval '20 minutes'`,
      ),
    );

  const prefs = await fetchPreferenceMap(rows.map((row) => row.userId));
  const candidates: Candidate[] = rows
    .filter((row) => preferenceFor(prefs, row.userId).submissionUpdates)
    .map((row) => {
      const rejected = row.status === 'REJECTED';
      const keyed = rejected
        ? dedupKeys.SUBMISSION_REJECTED({ submissionId: row.submissionId })
        : dedupKeys.SUBMISSION_APPROVED({ submissionId: row.submissionId });
      const data = row.mergedEventId
        ? { submissionId: row.submissionId, eventId: row.mergedEventId }
        : { submissionId: row.submissionId };
      return {
        userId: row.userId,
        ...keyed,
        title: rejected
          ? `Your submission "${row.eventTitle}" was not approved`
          : `Your submission "${row.eventTitle}" is live`,
        body: null,
        data,
      };
    });

  return insertNotifications(candidates);
}

/**
 * Role changes in the last 24 hours, for USER and PROMOTER only (ADMIN is set by SQL and never
 * notified). Sent regardless of notification preferences. The wide window lets a dispatcher outage
 * recover; the dedup key makes the overlap free. If a user's role changed twice inside the window,
 * only the latest state is notified.
 */
export async function scanRoleChanges(): Promise<number> {
  const rows = await db
    .select({ userId: users.id, role: users.role, roleChangedAt: users.roleChangedAt })
    .from(users)
    .where(
      and(
        inArray(users.role, ['USER', 'PROMOTER']),
        sql`${users.roleChangedAt} >= now() - interval '24 hours'`,
        // Skips future-dated and 'infinity' values (hand-written SQL only); toISOString() throws on infinity.
        sql`${users.roleChangedAt} <= now()`,
      ),
    );

  const threshold = config.submissions.promoterAutoPublishAfter;
  const candidates: Candidate[] = [];
  for (const row of rows) {
    // The query filters out nulls and ADMIN; this narrows the types.
    if (!row.roleChangedAt || row.role === 'ADMIN') continue;
    const promoted = row.role === 'PROMOTER';
    candidates.push({
      userId: row.userId,
      ...dedupKeys.ROLE_CHANGED({
        userId: row.userId,
        roleChangedAt: row.roleChangedAt,
        role: row.role,
      }),
      title: promoted ? "You're now a promoter on The Drop" : 'Your promoter access was removed',
      body: promoted
        ? threshold === 0
          ? 'Your submissions now publish automatically.'
          : `Once ${threshold} of your submissions ${threshold === 1 ? 'is' : 'are'} approved, new ones publish automatically.`
        : 'New submissions will be reviewed before they go live.',
      data: { role: row.role },
    });
  }

  return insertNotifications(candidates);
}

/**
 * Promoter applications rejected in the last 24 hours. Sent regardless of notification preferences.
 * The admin's review notes are shown on the applicant's profile and never copied here.
 */
export async function scanPromoterApplicationRejections(): Promise<number> {
  const rows = await db
    .select({ userId: promoterApplications.userId, applicationId: promoterApplications.id })
    .from(promoterApplications)
    .where(
      and(
        eq(promoterApplications.status, 'REJECTED'),
        sql`${promoterApplications.reviewedAt} >= now() - interval '24 hours'`,
        // Skips future-dated and 'infinity' values (hand-written SQL only).
        sql`${promoterApplications.reviewedAt} <= now()`,
      ),
    );

  const candidates: Candidate[] = rows.map((row) => ({
    userId: row.userId,
    ...dedupKeys.PROMOTER_APPLICATION_REJECTED({ applicationId: row.applicationId }),
    title: "Your promoter application wasn't approved",
    body: 'See your profile for details.',
    data: { applicationId: row.applicationId },
  }));

  return insertNotifications(candidates);
}
