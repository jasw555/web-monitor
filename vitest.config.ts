import { defineConfig } from 'vitest/config';
import { readFileSync } from 'node:fs';

interface RootPackageJson {
  readonly version: string;
}

const rootPackage = JSON.parse(
  readFileSync(new URL('./package.json', import.meta.url), 'utf8'),
) as RootPackageJson;

/**
 * 根级 Vitest 配置，供 workspace 包复用。
 * core、utils 和五个插件全部纳入统计。除全局门槛外，core 另设独立门槛，避免插件
 * 的高覆盖率掩盖队列、生命周期和传输等核心逻辑的回归。
 */
export default defineConfig({
  define: {
    __JASW_SDK_VERSION__: JSON.stringify(rootPackage.version),
  },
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
      include: [
        'packages/core/src/**/*.ts',
        'packages/plugin-*/src/**/*.ts',
        'packages/utils/src/**/*.ts',
      ],
      exclude: ['**/*.d.ts', '**/*.test.{ts,tsx}', '**/*.spec.{ts,tsx}', '**/types.ts'],
      thresholds: {
        lines: 90,
        functions: 90,
        branches: 90,
        statements: 90,
        'packages/core/src/**': {
          lines: 90,
          functions: 90,
          branches: 90,
          statements: 90,
        },
      },
    },
  },
});
