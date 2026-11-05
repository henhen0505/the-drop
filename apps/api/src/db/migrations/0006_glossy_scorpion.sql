ALTER TABLE "notifications" ADD COLUMN "dedup_key" text;--> statement-breakpoint
UPDATE "notifications" SET "dedup_key" = CASE
  WHEN "type" = 'EVENT_TOMORROW' AND "data"->>'eventId' IS NOT NULL AND "data"->>'eventDate' IS NOT NULL
    THEN 'EVENT_TOMORROW:' || ("data"->>'eventId') || ':' || ("data"->>'eventDate')
  WHEN "type" IN ('EVENT_CANCELLED', 'EVENT_RESCHEDULED', 'ARTIST_NEW_EVENT') AND "data"->>'eventId' IS NOT NULL
    THEN "type"::text || ':' || ("data"->>'eventId')
  WHEN "type" IN ('SUBMISSION_APPROVED', 'SUBMISSION_REJECTED') AND "data"->>'submissionId' IS NOT NULL
    THEN "type"::text || ':' || ("data"->>'submissionId')
  ELSE "type"::text || ':legacy:' || "id"::text
END;--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "notifications" GROUP BY "user_id", "dedup_key" HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'notifications has duplicate (user_id, dedup_key) after backfill; resolve manually before migrating';
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "notifications" ALTER COLUMN "dedup_key" SET NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_notifications_user_dedup_key" ON "notifications" USING btree ("user_id","dedup_key");--> statement-breakpoint
DROP INDEX "idx_notifications_unique_event_tomorrow";--> statement-breakpoint
DROP INDEX "idx_notifications_unique_event_cancelled";--> statement-breakpoint
DROP INDEX "idx_notifications_unique_event_rescheduled";--> statement-breakpoint
DROP INDEX "idx_notifications_unique_artist_new_event";--> statement-breakpoint
DROP INDEX "idx_notifications_unique_submission_approved";--> statement-breakpoint
DROP INDEX "idx_notifications_unique_submission_rejected";
