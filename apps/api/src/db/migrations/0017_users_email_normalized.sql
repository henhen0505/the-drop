-- Every stored email is plain printable ASCII, trimmed and lower-case. COLLATE "C" pins lower() and the
-- character class to ASCII, so the result doesn't depend on the database locale; it agrees with the API's
-- ASCII check, trim() and toLowerCase() in emailSchema. Deploy with the code that normalizes before it
-- matches: old code lets a mixed-case register or login through, and this constraint turns the insert
-- into a 23514.
-- The UPDATE strips leading and trailing space, tab, CR, LF, FF and VT, then lower-cases. It touches only
-- rows that need it. A row it can't fix (non-ASCII, or whitespace inside) fails the constraint with a
-- 23514, and two rows that differ only by case or padding fail with a 23505 on users_email_unique. Either
-- way the whole batch rolls back. Check first, and fix or merge those rows by hand, since an account
-- can't be picked here:
--   SELECT lower(btrim(email, ' ' || E'\t\n\r\f' || chr(11)) COLLATE "C") AS email, count(*), array_agg(id) FROM users GROUP BY 1 HAVING count(*) > 1;
--   SELECT id FROM users WHERE btrim(email, ' ' || E'\t\n\r\f' || chr(11)) COLLATE "C" !~ '^[!-~]+$';
-- ADD CONSTRAINT scans users under ACCESS EXCLUSIVE until the one-transaction batch commits.
-- Rollback: ALTER TABLE "users" DROP CONSTRAINT "users_email_normalized";
-- That drops the constraint only. The original casing of rewritten rows is not kept. It also leaves this
-- migration's row in drizzle.__drizzle_migrations, and drizzle decides what to run by created_at alone, so
-- a later migrate will not re-apply 0017. To apply it again, run both statements below by hand.
UPDATE "users" SET "email" = lower(btrim("email", ' ' || E'\t\n\r\f' || chr(11)) COLLATE "C") WHERE "email" <> lower(btrim("email", ' ' || E'\t\n\r\f' || chr(11)) COLLATE "C");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_email_normalized" CHECK ("users"."email" = lower("users"."email" COLLATE "C") AND "users"."email" COLLATE "C" ~ '^[!-~]+$');
