-- Deploy order: run BEFORE any code from this release. New code claims a login_throttle bucket before
-- every password check, so with the table missing every password login fails closed (42P01, a 503).
-- Old code is unaffected: it never names either table.
-- Two new tables, no foreign keys (the throttle statements run on the pool, outside any transaction that
-- holds the session lock, and a bucket key can exist for an email with no account). Safe on a populated
-- database.
-- Reversible: DROP TABLE "login_throttle"; DROP TABLE "device_trust_grants".
CREATE TABLE "device_trust_grants" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"older_at" timestamp with time zone,
	"newer_at" timestamp with time zone NOT NULL,
	CONSTRAINT "device_trust_grants_order" CHECK ("device_trust_grants"."older_at" IS NULL OR "device_trust_grants"."older_at" <= "device_trust_grants"."newer_at")
);
--> statement-breakpoint
CREATE TABLE "login_throttle" (
	"key_hash" text PRIMARY KEY NOT NULL,
	"is_device" boolean NOT NULL,
	"failures" integer NOT NULL,
	"last_failure_at" timestamp with time zone NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"locked_at" timestamp with time zone,
	CONSTRAINT "login_throttle_key_hash_hex" CHECK ("login_throttle"."key_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "login_throttle_failures_nonneg" CHECK ("login_throttle"."failures" >= 0),
	CONSTRAINT "login_throttle_lock_device_only" CHECK ("login_throttle"."locked_at" IS NULL OR "login_throttle"."is_device")
);
