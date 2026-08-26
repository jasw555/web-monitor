import { defineConfig } from 'vitest/config';

/**
 * 根级 Vitest 配置，供 workspace 包复用。
 * 核心模块覆盖率门槛统一设为 90%，并输出文本、JSON 与 HTML 报告。
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'happy-dom',
    include: [
      'packages/*/src/**/*.{test,spec}.{ts,tsx}',
      'packages/test/src/**/*.{test,spec}.{ts,tsx}',
    ],
    exclude: ['**/node_modules/**', '**/dist/**', '**/coverage/**'],
    passWithNoTests: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary', 'html'],
      reportsDirectory: './coverage',
      include: ['packages/core/src/**/*.ts', 'packages/utils/src/**/*.ts'],
      exclude: [
        '**/*.d.ts',
        '**/*.test.{ts,tsx}',
        '**/*.spec.{ts,tsx}',
        '**/index.{ts,tsx}',
        '**/types.ts',
      ],
      thresholds: {
        lines: 90,
        functions: 90,
        branches: 90,
        statements: 90,
      },
    },
  },
});
