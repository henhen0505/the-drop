import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['test/**/*.test.ts'],
    // Each file synthesizes whole stacks, which takes seconds.
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
