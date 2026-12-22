import { db, pool } from '../client';
import { seedGenres } from './seed-genres';

async function seed(): Promise<void> {
  console.log('Seeding genres...');
  const inserted = await seedGenres(db);
  console.log(`Genre seed complete (${inserted} new).`);
  await pool.end();
}

seed().catch((err: unknown) => {
  console.error('Genre seed failed:', err);
  process.exit(1);
});
