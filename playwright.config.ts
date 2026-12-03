import { defineConfig } from '@playwright/test';

/** 页面缓存恢复和离页上报测试需要完整 Chromium 的页面生命周期。 */
export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: false,
  workers: 1,
  retries: process.env['CI'] ? 1 : 0,
  timeout: 30_000,
  expect: { timeout: 5000 },
  outputDir: '.local/playwright/results',
  reporter: [['list'], ['html', { outputFolder: '.local/playwright/report', open: 'never' }]],
  use: {
    baseURL: 'http://127.0.0.1:4179',
    headless: true,
    channel: process.env['PLAYWRIGHT_CHANNEL'] || 'chromium',
    launchOptions: { ignoreDefaultArgs: ['--disable-back-forward-cache'] },
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node node_modules/vite/bin/vite.js --config tests/browser/vite.config.ts',
    url: 'http://127.0.0.1:4179/tests/browser/',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
