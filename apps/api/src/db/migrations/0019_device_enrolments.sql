-- Deploy order: run BEFORE any code from this release. With the table missing, creating and redeeming a
-- sign-in code fail with a 503 (42P01). Old code never names it.
-- New table, safe on a populated database. Reversible: DROP TABLE "device_enrolments";
CREATE TABLE "device_enrolments" (
	"code_hash" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"issued_by" text NOT NULL,
	"password_digest" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	CONSTRAINT "device_enrolments_code_hash_hex" CHECK ("device_enrolments"."code_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "device_enrolments_password_digest_hex" CHECK ("device_enrolments"."password_digest" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "device_enrolments_issued_by" CHECK ("device_enrolments"."issued_by" IN ('self', 'admin'))
);
--> statement-breakpoint
ALTER TABLE "device_enrolments" ADD CONSTRAINT "device_enrolments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;