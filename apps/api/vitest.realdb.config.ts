import { defineConfig } from 'vitest/config';
import { resolveRealDbUrl } from './tests/realdb/guard';

// Real-Postgres lane: `npm run test:realdb -w apps/api`. Kept apart from vitest.config.ts, which
// points DATABASE_URL at a dead port so unit tests can't touch a database. Throws (the lane fails
// instead of skipping) when REALDB_DATABASE_URL is unset or unsafe. Migrations must already be
// applied to that database.
const realDbUrl = resolveRealDbUrl(process.env);

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/realdb/**/*.test.ts'],
    globals: false,
    // Tests share one database and one pool per file, so run files one at a time.
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: realDbUrl,
      JWT_SECRET: 'test-secret-at-least-32-characters!',
    },
  },
});
