import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    // Real-Postgres tests run only through vitest.realdb.config.ts (npm run test:realdb).
    exclude: [...configDefaults.exclude, 'tests/realdb/**'],
    globals: false,
    env: {
      NODE_ENV: 'test',
      // Nothing listens on port 1, so a stray unmocked query fails at once with ECONNREFUSED.
      DATABASE_URL: 'postgresql://unmocked:unmocked@127.0.0.1:1/unmocked_db_access_is_a_test_bug',
      JWT_SECRET: 'test-secret-at-least-32-characters!',
      LOG_PRETTY: 'false',
      DEV_LOG_RESET_LINKS: 'false',
      DEV_EXPOSE_ERROR_DETAILS: 'false',
    },
  },
});
