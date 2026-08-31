import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

import { build as viteBuild } from 'vite';

const projectRoot = process.cwd();
const distRoot = resolve(projectRoot, 'dist');
const entryThreshold = 15 * 1024;
const fullBundleThreshold = 15 * 1024;
const publicEsmEntries = [
  'core/index.mjs',
  'plugins/action/index.mjs',
  'plugins/error/index.mjs',
  'plugins/performance/index.mjs',
  'plugins/pv/index.mjs',
  'utils/index.mjs',
];

/** 将字节数格式化为便于阅读的 KiB。 */
function formatKib(bytes) {
  return `${(bytes / 1024).toFixed(2)} KiB`;
}

/**
 * 生成跨平台的相对 ESM specifier。
 * 临时目录放在项目根目录下，确保 Windows 下不会出现跨盘符路径。
 */
function toModuleSpecifier(fromDirectory, target) {
  const path = relative(fromDirectory, target).replaceAll('\\', '/');
  return path.startsWith('.') ? path : `./${path}`;
}

/**
 * 用真实消费者入口执行一次 Vite production build，并返回唯一产物。
 * fixture 会实例化 core 与四个插件，Rollup 因此可以按真实使用方式完成 tree shaking、
 * 模块合并和生产压缩；时间复杂度主要由 Rollup 构建决定。
 */
async function buildFullBundle() {
  const temporaryRoot = await mkdtemp(resolve(projectRoot, '.size-check-'));
  const fixturePath = resolve(temporaryRoot, 'full-monitor.mjs');
  const outputDirectory = resolve(temporaryRoot, 'output');
  const outputPath = resolve(outputDirectory, 'full-monitor.mjs');
  const entry = (path) => JSON.stringify(toModuleSpecifier(temporaryRoot, resolve(distRoot, path)));

  const fixture = [
    `import Tracker from ${entry('core/index.mjs')};`,
    `import { ActionPlugin } from ${entry('plugins/action/index.mjs')};`,
    `import { ErrorPlugin } from ${entry('plugins/error/index.mjs')};`,
    `import { PerformancePlugin } from ${entry('plugins/performance/index.mjs')};`,
    `import { PVPlugin } from ${entry('plugins/pv/index.mjs')};`,
    '',
    'export function createFullMonitor() {',
    '  const tracker = new Tracker();',
    '  tracker.use(new ErrorPlugin());',
    '  tracker.use(new PerformancePlugin());',
    '  tracker.use(new ActionPlugin());',
    '  tracker.use(new PVPlugin());',
    '  return tracker;',
    '}',
    '',
  ].join('\n');

  try {
    await writeFile(fixturePath, fixture, 'utf8');
    await viteBuild({
      configFile: false,
      root: temporaryRoot,
      logLevel: 'silent',
      build: {
        emptyOutDir: true,
        minify: 'terser',
        outDir: outputDirectory,
        sourcemap: false,
        target: 'es2019',
        terserOptions: {
          format: {
            comments: false,
          },
        },
        lib: {
          entry: fixturePath,
          fileName: () => 'full-monitor.mjs',
          formats: ['es'],
          name: 'JaswWebMonitorSizeFixture',
        },
        rollupOptions: {
          output: {
            inlineDynamicImports: true,
          },
        },
      },
    });

    return await readFile(outputPath);
  } finally {
    await rm(temporaryRoot, {
      force: true,
      maxRetries: 3,
      recursive: true,
      retryDelay: 100,
    });
  }
}

function isMissingFileError(error) {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

try {
  const sizes = await Promise.all(
    publicEsmEntries.map(async (entry) => {
      const file = resolve(distRoot, entry);
      const compressed = gzipSync(await readFile(file), { level: 9 });
      return { bytes: compressed.byteLength, entry };
    }),
  );

  const oversized = sizes.filter(({ bytes }) => bytes > entryThreshold);
  for (const { bytes, entry } of sizes) {
    console.log(`gzip ${entry}: ${formatKib(bytes)}`);
  }

  const fullBundle = gzipSync(await buildFullBundle(), { level: 9 });
  console.log(
    `真实生产单包（core + 四插件）: ${formatKib(fullBundle.byteLength)} / ${formatKib(fullBundleThreshold)}；单入口门槛: ${formatKib(entryThreshold)}`,
  );

  if (oversized.length > 0) {
    console.error(
      `以下入口超过 ${formatKib(entryThreshold)} gzip 门槛：${oversized
        .map(({ entry }) => entry)
        .join(', ')}`,
    );
    process.exitCode = 1;
  }

  if (fullBundle.byteLength > fullBundleThreshold) {
    console.error(`core + 四插件的真实生产单包超过 ${formatKib(fullBundleThreshold)} gzip 门槛。`);
    process.exitCode = 1;
  }
} catch (error) {
  if (isMissingFileError(error)) {
    console.error('未找到完整 dist，请先执行 pnpm build。');
    process.exitCode = 1;
  } else {
    throw error;
  }
}
