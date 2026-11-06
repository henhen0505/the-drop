import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    globals: false,
    env: {
      NODE_ENV: 'test',
      // Nothing listens on port 1, so a stray unmocked query fails at once with ECONNREFUSED.
      DATABASE_URL: 'postgresql://unmocked:unmocked@127.0.0.1:1/unmocked_db_access_is_a_test_bug',
      JWT_SECRET: 'test-secret-at-least-32-characters!',
    },
  },
});
