import { defineConfig } from '@playwright/test';

const port = '3100';
const baseURL = `http://127.0.0.1:${port}`;
const databaseURL = process.env.DATABASE_URL;
if (!databaseURL || !/^\/ovc_test_[0-9a-f]{16}$/.test(new URL(databaseURL).pathname)) {
  throw new Error('Run npm run test:e2e to start Playwright with a temporary database.');
}

export default defineConfig({
  testDir: './test/e2e',
  workers: 1,
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL,
    browserName: 'chromium',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    trace: 'on-first-retry',
  },
  webServer: {
    command: 'npm start',
    env: { DATABASE_URL: databaseURL, HOST: '127.0.0.1', PORT: port },
    reuseExistingServer: false,
    url: baseURL,
  },
});
