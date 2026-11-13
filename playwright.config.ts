import { defineConfig } from '@playwright/test';

const channel = process.env['PLAYWRIGHT_CHANNEL'];

/** 默认使用 CI 安装的 Chromium；本机可指定 chrome 或 msedge。 */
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
    launchOptions: { ignoreDefaultArgs: ['--disable-back-forward-cache'] },
    trace: 'retain-on-failure',
    ...(channel ? { channel } : {}),
  },
  webServer: {
    command: 'node node_modules/vite/bin/vite.js --config tests/browser/vite.config.ts',
    url: 'http://127.0.0.1:4179/tests/browser/',
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
