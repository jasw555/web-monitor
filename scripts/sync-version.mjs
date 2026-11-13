/**
 * 以根 package.json 为版本来源，同步私有 workspace 的版本号，避免发布前出现漂移。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = process.cwd();
const rootPackagePath = resolve(root, 'package.json');
const rootPackage = JSON.parse(await readFile(rootPackagePath, 'utf8'));
const packagePaths = [
  'packages/core/package.json',
  'packages/plugin-error/package.json',
  'packages/plugin-performance/package.json',
  'packages/plugin-network/package.json',
  'packages/plugin-action/package.json',
  'packages/plugin-pv/package.json',
  'packages/utils/package.json',
  'packages/test/package.json',
];

for (const relativePath of packagePaths) {
  const path = resolve(root, relativePath);
  const packageJson = JSON.parse(await readFile(path, 'utf8'));
  packageJson.version = rootPackage.version;
  await writeFile(path, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');
}

console.log(`已将 workspace 版本同步为 ${rootPackage.version}`);
