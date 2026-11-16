-- Deploy order: run this migration BEFORE any code from this release.
-- The preference reads in all six preference-filtered scans and the notification-preferences GET/PATCH
-- select report_updates, so code shipped first fails them (42703 errors and 500s). The 20-minute-window
-- scans then lose notifications permanently. Same ordering as 0011 and 0013.
-- drizzle applies pending migrations in one transaction and a value added by ALTER TYPE ... ADD VALUE
-- cannot be used in that same transaction: nothing in this migration may use 'REPORT_REVIEWED'.
ALTER TYPE "public"."notification_type" ADD VALUE 'REPORT_REVIEWED';--> statement-breakpoint
ALTER TABLE "notification_preferences" ADD COLUMN "report_updates" boolean DEFAULT true NOT NULL;