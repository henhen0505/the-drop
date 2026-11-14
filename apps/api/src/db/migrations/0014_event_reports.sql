CREATE TYPE "public"."report_reason" AS ENUM('WRONG_DATE_TIME', 'WRONG_VENUE', 'WRONG_LINEUP', 'BROKEN_TICKET_LINK', 'CANCELLED_OR_POSTPONED', 'DUPLICATE', 'SPAM', 'SCAM', 'INAPPROPRIATE', 'OTHER');--> statement-breakpoint
CREATE TYPE "public"."report_resolution" AS ENUM('EVENT_UPDATED', 'EVENT_CANCELLED', 'EVENT_UNPUBLISHED', 'EVENT_MERGED', 'ALREADY_FIXED');--> statement-breakpoint
CREATE TYPE "public"."report_status" AS ENUM('OPEN', 'RESOLVED', 'DISMISSED');--> statement-breakpoint
CREATE TABLE "event_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_id" uuid NOT NULL,
	"reporter_id" uuid NOT NULL,
	"reason" "report_reason" NOT NULL,
	"details" text,
	"duplicate_of_event_id" uuid,
	"event_snapshot" jsonb NOT NULL,
	"status" "report_status" DEFAULT 'OPEN' NOT NULL,
	"resolution" "report_resolution",
	"resolution_note" text,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_event_reports_state" CHECK (("event_reports"."status" = 'OPEN' AND "event_reports"."resolution" IS NULL AND "event_reports"."reviewed_at" IS NULL)
        OR ("event_reports"."status" = 'RESOLVED' AND "event_reports"."resolution" IS NOT NULL AND "event_reports"."reviewed_at" IS NOT NULL)
        OR ("event_reports"."status" = 'DISMISSED' AND "event_reports"."resolution" IS NULL AND "event_reports"."reviewed_at" IS NOT NULL)),
	CONSTRAINT "chk_event_reports_other" CHECK ("event_reports"."reason" <> 'OTHER' OR "event_reports"."details" IS NOT NULL),
	CONSTRAINT "chk_event_reports_duplicate" CHECK ("event_reports"."duplicate_of_event_id" IS NULL
        OR ("event_reports"."reason" = 'DUPLICATE' AND "event_reports"."duplicate_of_event_id" <> "event_reports"."event_id"))
);
--> statement-breakpoint
ALTER TABLE "event_reports" ADD CONSTRAINT "event_reports_event_id_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."events"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_reports" ADD CONSTRAINT "event_reports_reporter_id_users_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_reports" ADD CONSTRAINT "event_reports_duplicate_of_event_id_events_id_fk" FOREIGN KEY ("duplicate_of_event_id") REFERENCES "public"."events"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "event_reports" ADD CONSTRAINT "event_reports_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_event_reports_open_per_reporter" ON "event_reports" USING btree ("event_id","reporter_id") WHERE "event_reports"."status" = 'OPEN';--> statement-breakpoint
CREATE INDEX "idx_event_reports_open" ON "event_reports" USING btree ("event_id","created_at") WHERE "event_reports"."status" = 'OPEN';--> statement-breakpoint
CREATE INDEX "idx_event_reports_event" ON "event_reports" USING btree ("event_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_event_reports_reporter" ON "event_reports" USING btree ("reporter_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_event_reports_reviewed" ON "event_reports" USING btree ("reviewed_at") WHERE "event_reports"."reviewed_at" is not null;--> statement-breakpoint
CREATE INDEX "idx_event_reports_dup" ON "event_reports" USING btree ("duplicate_of_event_id") WHERE "event_reports"."duplicate_of_event_id" is not null;--> statement-breakpoint
CREATE TRIGGER trg_event_reports_updated_at BEFORE UPDATE ON event_reports FOR EACH ROW EXECUTE FUNCTION set_updated_at();
