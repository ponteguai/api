import { defineConfig } from '@playwright/test';

const CI = Boolean(process.env.CI);

// No browser: the API contract behind the frontends (uploads, totals, OpenAPI, buyer e-mails, refunds, admin, domains...).
// Run `pnpm e2e:up` first; the specs read the stack's state file.
export default defineConfig({
  testDir: './tests/api',
  testMatch: /.*\.api\.spec\.ts/,
  outputDir: 'test-results',
  // Every test builds its own tenant/store through the API, so files and tests can run side by side
  fullyParallel: true,
  forbidOnly: CI,
  // Retries hide flakiness: off locally, a safety net on CI
  retries: Number(process.env.E2E_RETRIES ?? (CI ? 2 : 0)),
  workers: Number(process.env.E2E_WORKERS ?? (CI ? 2 : 4)),
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [
    [CI ? 'github' : 'list'],
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
    ['junit', { outputFile: 'test-results/junit.xml' }],
  ],
});
