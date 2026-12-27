import { defineConfig } from '@playwright/test';

// End-to-end tests of the main flows, in a real browser against the built app. The flows
// build on each other (set up, sign in, make a ticket ...), so they run one after another.
export default defineConfig({
  testDir: './tests',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  forbidOnly: Boolean(process.env.CI),
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:4173',
    timezoneId: 'Africa/Johannesburg',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node server.mjs',
    url: 'http://localhost:4173/api/health',
    timeout: 120_000,
  },
});
