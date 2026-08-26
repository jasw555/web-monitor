import { gzipSync } from 'node:zlib';
import { readdir, readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';

const distRoot = resolve(process.cwd(), 'dist');
const threshold = 15 * 1024;

/**
 * 找到所有可被用户直接引入的 ESM 入口。
 * 每个入口单独检查，而不是把互斥的子路径相加；应用通常只会加载其中一个入口。
 */
async function collectFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectFiles(path)));
    } else if (entry.name.endsWith('.mjs')) {
      files.push(path);
    }
  }
  return files;
}

function formatKib(bytes) {
  return `${(bytes / 1024).toFixed(2)} KiB`;
}

try {
  const files = await collectFiles(distRoot);
  if (files.length === 0) {
    throw Object.assign(new Error('未找到 ESM 入口'), { code: 'ENOENT' });
  }

  const sizes = [];
  for (const file of files) {
    const compressed = gzipSync(await readFile(file), { level: 9 });
    sizes.push({ file, bytes: compressed.byteLength });
  }

  const oversized = sizes.filter(({ bytes }) => bytes > threshold);
  for (const { file, bytes } of sizes.sort((left, right) => left.file.localeCompare(right.file))) {
    console.log(`gzip ${relative(distRoot, file)}: ${formatKib(bytes)}`);
  }
  const total = sizes.reduce((sum, { bytes }) => sum + bytes, 0);
  console.log(`ESM 入口合计（仅供参考）: ${formatKib(total)}；单入口门槛: ${formatKib(threshold)}`);

  if (oversized.length > 0) {
    console.error(
      `以下入口超过 ${formatKib(threshold)} gzip 门槛：${oversized
        .map(({ file }) => relative(distRoot, file))
        .join(', ')}`,
    );
    process.exitCode = 1;
  }
} catch (error) {
  if (error?.code === 'ENOENT') {
    console.error('未找到 dist，请先执行 pnpm build。');
    process.exitCode = 1;
  } else {
    throw error;
  }
}
