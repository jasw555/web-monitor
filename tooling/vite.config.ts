import { builtinModules } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { defineConfig, type UserConfig } from 'vite';

/** package.json 中构建配置会读取的最小元数据结构。 */
interface PackageJson {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly dependencies?: unknown;
  readonly peerDependencies?: unknown;
}

const rootPackage = readPackageJson(resolve(import.meta.dirname, '..'));
const sdkVersion = typeof rootPackage.version === 'string' ? rootPackage.version : '0.0.0';

/** 各 workspace 库构建共用的选项。 */
export interface LibraryBuildOptions {
  /** 包目录绝对路径，默认使用当前工作目录。 */
  readonly packageRoot?: string;
  /** 相对于 `packageRoot` 的入口文件，也可以直接传绝对路径。 */
  readonly entry?: string;
  /** 相对于 `packageRoot` 的输出目录，也可以直接传绝对路径。 */
  readonly outDir?: string;
  /** 额外声明为 Rollup external 的包名。 */
  readonly external?: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readPackageJson(packageRoot: string): PackageJson {
  const packageJsonPath = resolve(packageRoot, 'package.json');
  if (!existsSync(packageJsonPath)) {
    return {};
  }

  try {
    const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function packageNames(value: unknown): readonly string[] {
  if (!isRecord(value)) {
    return [];
  }

  return Object.keys(value);
}

function isNodeBuiltin(id: string): boolean {
  return id.startsWith('node:') || builtinModules.includes(id);
}

function outputDirectory(packageRoot: string, packageName: string): string {
  if (packageName === '@jasw/tracker-sdk-core') {
    return resolve(packageRoot, '../../dist/core');
  }
  if (packageName === '@jasw/tracker-sdk-utils') {
    return resolve(packageRoot, '../../dist/utils');
  }
  if (packageName.startsWith('@jasw/tracker-sdk-plugin-')) {
    const pluginName = packageName.replace('@jasw/tracker-sdk-plugin-', '');
    return resolve(packageRoot, `../../dist/plugins/${pluginName}`);
  }
  return resolve(packageRoot, 'dist');
}

/**
 * 创建面向 npm 发布的 Vite 库构建配置。
 *
 * 所有 workspace 包共享一套输出约定，避免每个包重复维护 Rollup 配置。构建结果同时
 * 生成 ESM (`index.mjs`) 与 CommonJS (`index.cjs`)；Rollup 会将依赖包与
 * Node 内置模块标记为 external，从而保持产物轻量。配置计算本身为 O(d)，其中 d
 * 是 package.json 中声明的依赖数量。
 */
export function createLibraryViteConfig(options: LibraryBuildOptions = {}): UserConfig {
  const packageRoot = resolve(options.packageRoot ?? process.cwd());
  const metadata = readPackageJson(packageRoot);
  const packageName = typeof metadata.name === 'string' ? metadata.name : 'web-tracker';
  const declaredExternals = [
    ...packageNames(metadata.dependencies),
    ...packageNames(metadata.peerDependencies),
    ...(options.external ?? []),
  ];
  const externalSet = new Set(declaredExternals);
  const entry = options.entry
    ? resolve(packageRoot, options.entry)
    : resolve(packageRoot, 'src/index.ts');
  const outDir = options.outDir
    ? resolve(packageRoot, options.outDir)
    : outputDirectory(packageRoot, packageName);

  return defineConfig({
    root: packageRoot,
    define: {
      __JASW_SDK_VERSION__: JSON.stringify(sdkVersion),
    },
    // 源码和声明文件保留注释，运行时入口不携带 JSDoc，避免文档影响 gzip 体积。
    esbuild: {
      legalComments: 'none',
    },
    resolve: {
      conditions: ['import', 'module', 'browser', 'default'],
    },
    build: {
      outDir,
      emptyOutDir: true,
      sourcemap: true,
      target: 'es2019',
      // Vite 的 ESM 库模式会保留部分注释；用 Terser 统一移除运行时 JSDoc，
      // 让源码可读性和发布包体积各自独立。
      minify: 'terser',
      terserOptions: {
        format: {
          comments: false,
        },
      },
      lib: {
        entry,
        name: packageName.replace(/[^A-Za-z0-9_$]+/g, '_'),
        formats: ['es', 'cjs'],
        fileName: (format) => (format === 'es' ? 'index.mjs' : 'index.cjs'),
      },
      rollupOptions: {
        external: (id) => {
          if (isNodeBuiltin(id)) {
            return true;
          }

          // 根发布包提供公共 utils 子路径；让消费者合并一次，避免每个插件内联副本。
          if (id === '@jasw/tracker-sdk-utils') return true;

          if (id.startsWith('@jasw/tracker-sdk-')) {
            return false;
          }

          for (const dependency of externalSet) {
            if (id === dependency || id.startsWith(`${dependency}/`)) {
              return true;
            }
          }

          return false;
        },
        output: {
          exports: 'named',
          paths: { '@jasw/tracker-sdk-utils': '@jasw/web-monitor/utils' },
          assetFileNames: 'assets/[name][extname]',
        },
      },
    },
  });
}

export default createLibraryViteConfig();
