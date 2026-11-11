CREATE TYPE "public"."promoter_application_status" AS ENUM('PENDING', 'APPROVED', 'REJECTED');--> statement-breakpoint
CREATE TABLE "promoter_applications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"organization_name" text NOT NULL,
	"website_url" text,
	"social_url" text,
	"message" text,
	"status" "promoter_application_status" DEFAULT 'PENDING' NOT NULL,
	"reviewed_by" uuid,
	"reviewed_at" timestamp with time zone,
	"review_notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chk_promoter_applications_link" CHECK ("promoter_applications"."website_url" IS NOT NULL OR "promoter_applications"."social_url" IS NOT NULL),
	CONSTRAINT "chk_promoter_applications_review" CHECK (("promoter_applications"."status" = 'PENDING') = ("promoter_applications"."reviewed_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "promoter_applications" ADD CONSTRAINT "promoter_applications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promoter_applications" ADD CONSTRAINT "promoter_applications_reviewed_by_users_id_fk" FOREIGN KEY ("reviewed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_promoter_applications_pending" ON "promoter_applications" USING btree ("user_id") WHERE "promoter_applications"."status" = 'PENDING';--> statement-breakpoint
CREATE INDEX "idx_promoter_applications_queue" ON "promoter_applications" USING btree ("status","created_at","id");--> statement-breakpoint
CREATE INDEX "idx_promoter_applications_user" ON "promoter_applications" USING btree ("user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "idx_promoter_applications_reviewed" ON "promoter_applications" USING btree ("reviewed_at") WHERE "promoter_applications"."reviewed_at" is not null;--> statement-breakpoint
CREATE TRIGGER trg_promoter_applications_updated_at BEFORE UPDATE ON promoter_applications FOR EACH ROW EXECUTE FUNCTION set_updated_at();
