import path from 'node:path';
import { defineConfig, devices } from '@playwright/test';
import { API_URL, WEB_URL } from './tests/support';

// Browser suite for the SCOPE.md MVP story and the qa click-through flows. `npm run test:e2e` from the
// repo root. Needs E2E_DATABASE_URL (a throwaway database, recreated every run) and JWT_SECRET.
export default defineConfig({
  testDir: './tests',
  outputDir: './test-results',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: process.env.CI ? 2 : 4,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL: WEB_URL,
    locale: 'en-US',
    timezoneId: 'America/New_York',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'setup', testMatch: /seed\.setup\.ts/ },
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      dependencies: ['setup'],
      testIgnore: /phone\.spec\.ts/,
    },
    {
      name: 'phone',
      use: { ...devices['Pixel 7'] },
      dependencies: ['setup'],
      testMatch: /phone\.spec\.ts/,
    },
  ],
  webServer: [
    {
      command: 'node scripts/start-api.mjs',
      url: `${API_URL}/api/v1/health`,
      reuseExistingServer: false,
      timeout: 180_000,
      stdout: 'ignore',
      stderr: 'pipe',
    },
    {
      // --strictPort: fail instead of moving to 5174 when another session holds 5173.
      command: 'npm run dev -w apps/web -- --port 5173 --strictPort',
      cwd: path.resolve(__dirname, '../..'),
      url: WEB_URL,
      reuseExistingServer: false,
      timeout: 120_000,
    },
  ],
});
