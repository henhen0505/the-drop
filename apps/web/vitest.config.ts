import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.tsx', 'src/**/*.test.ts'],
    setupFiles: ['./src/test-setup.ts'],
    // The session harness imports the whole app fresh per tab. The first test in such a file takes
    // ~2 s alone and went past the 5 s default under a loaded full run.
    testTimeout: 15_000,
  },
});
