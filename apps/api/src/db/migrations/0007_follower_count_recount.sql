-- trg_follower_count now owns artists.follower_count (the app no longer updates it).
-- A follow is not an edit to the artist, so follower-only updates leave
-- artists.updated_at alone.
DROP TRIGGER IF EXISTS trg_artists_updated_at ON artists;
--> statement-breakpoint
CREATE TRIGGER trg_artists_updated_at
  BEFORE UPDATE ON artists
  FOR EACH ROW
  WHEN ((to_jsonb(NEW) - 'follower_count' - 'updated_at') IS DISTINCT FROM (to_jsonb(OLD) - 'follower_count' - 'updated_at'))
  EXECUTE FUNCTION set_updated_at();
--> statement-breakpoint
-- Idempotent recount: repairs counts inflated by the old double increment.
UPDATE artists a
SET follower_count = sub.n
FROM (
  SELECT a2.id, count(f.user_id)::int AS n
  FROM artists a2
  LEFT JOIN user_artist_follows f ON f.artist_id = a2.id
  GROUP BY a2.id
) sub
WHERE a.id = sub.id AND a.follower_count <> sub.n;
