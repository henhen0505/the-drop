-- Deploy order: run BEFORE any code from this release. New code names family_id in every refresh_tokens
-- insert/select (drizzle lists all columns), so code shipped first fails every login, refresh and logout.
-- Old code is unaffected: it never names the column and the DEFAULT supplies a family per insert.
-- Existing rows each become their own family: gen_random_uuid() is volatile, so Postgres evaluates it per
-- row while rewriting the table (ACCESS EXCLUSIVE until the one-transaction batch commits; the cost scales
-- with the table, which is empty at first deploy). There is no replaced_by/lineage column to walk.
-- Reversible: DROP INDEX "idx_refresh_tokens_family"; ALTER TABLE "refresh_tokens" DROP COLUMN "family_id".
ALTER TABLE "refresh_tokens" ADD COLUMN "family_id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_refresh_tokens_family" ON "refresh_tokens" USING btree ("family_id");
