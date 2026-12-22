import { eq } from 'drizzle-orm';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { genres } from '../schema/genres';
import { GENRE_TREE } from './genre-data';

function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

// Any drizzle node-postgres database, with or without the app's schema object.
type SeedDb = NodePgDatabase<Record<string, unknown>>;

/**
 * Inserts the genre tree and returns how many rows were new. Idempotent (onConflictDoNothing) and
 * re-runnable. It runs on the database it is given and never touches a pool, so the migrator can
 * call it on its own client.
 */
export async function seedGenres(db: SeedDb): Promise<number> {
  let inserted = 0;

  for (const genre of GENRE_TREE) {
    const [parent] = await db
      .insert(genres)
      .values({ name: genre.name, slug: slugify(genre.name) })
      .onConflictDoNothing()
      .returning({ id: genres.id });

    let parentId = parent?.id;
    if (parentId) {
      inserted += 1;
    } else {
      // Already exists from a prior run -- look it up so children still get linked.
      const [existing] = await db
        .select({ id: genres.id })
        .from(genres)
        .where(eq(genres.slug, slugify(genre.name)));
      if (!existing) continue;
      parentId = existing.id;
    }

    for (const childName of genre.children ?? []) {
      const rows = await db
        .insert(genres)
        .values({ name: childName, slug: slugify(childName), parentId })
        .onConflictDoNothing()
        .returning({ id: genres.id });
      inserted += rows.length;
    }
  }

  return inserted;
}
