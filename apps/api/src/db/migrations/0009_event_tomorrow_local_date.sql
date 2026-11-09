-- Re-key EVENT_TOMORROW from the UTC calendar date to the event-local date.
-- Mirrors eventLocalDate() in notification-keys.ts; change both or neither. The two agree for IANA zone
-- names only, given the same tzdata version on both sides. Events whose timezone Postgres does not know
-- (or reads differently, like an offset string it would take with POSIX signs) are skipped and keep the
-- UTC-date key, which is what the app falls back to.
-- Only rows whose stored date equals the event's CURRENT start (in UTC) are converted: older rows belong to a
-- previous start time, and a UTC date alone can't be turned into a local date. A row is skipped if the user
-- already holds the target key (only possible after a reschedule); the existing row already covers that date.
WITH target AS (
  SELECT n.id, n.user_id, e.id AS event_id,
         to_char(e.starts_at AT TIME ZONE e.timezone, 'YYYY-MM-DD') AS local_date
  FROM notifications n
  JOIN events e ON e.id::text = n.data ->> 'eventId'
  WHERE n.type = 'EVENT_TOMORROW'
    AND e.timezone IN (SELECT name FROM pg_timezone_names)
    AND e.timezone ~ '^(UTC|GMT|[A-Z][A-Za-z]*(/[A-Z][A-Za-z0-9_+-]*)+)$' -- same shape isValidTimeZone() requires
    AND n.data ->> 'eventDate' = to_char(e.starts_at AT TIME ZONE 'UTC', 'YYYY-MM-DD')
)
UPDATE notifications n
SET dedup_key = 'EVENT_TOMORROW:' || t.event_id::text || ':' || t.local_date,
    data = jsonb_set(n.data, '{eventDate}', to_jsonb(t.local_date))
FROM target t
WHERE n.id = t.id
  AND n.dedup_key <> 'EVENT_TOMORROW:' || t.event_id::text || ':' || t.local_date
  AND NOT EXISTS (
    SELECT 1 FROM notifications o
    WHERE o.user_id = t.user_id
      AND o.id <> t.id
      AND o.dedup_key = 'EVENT_TOMORROW:' || t.event_id::text || ':' || t.local_date);
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "notifications" GROUP BY "user_id", "dedup_key" HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'notifications has duplicate (user_id, dedup_key) after EVENT_TOMORROW re-key; resolve manually before migrating';
  END IF;
END $$;
