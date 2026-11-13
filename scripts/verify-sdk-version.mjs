import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = process.cwd();
const packageJson = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'));
const coreEntries = [resolve(root, 'dist/core/index.mjs'), resolve(root, 'dist/core/index.cjs')];
const workspacePackages = [
  'packages/core/package.json',
  'packages/plugin-error/package.json',
  'packages/plugin-performance/package.json',
  'packages/plugin-network/package.json',
  'packages/plugin-action/package.json',
  'packages/plugin-pv/package.json',
  'packages/utils/package.json',
  'packages/test/package.json',
];

for (const relativePath of workspacePackages) {
  const workspacePackage = JSON.parse(await readFile(resolve(root, relativePath), 'utf8'));
  if (workspacePackage.version !== packageJson.version) {
    throw new Error(
      `${relativePath} 的版本 ${String(workspacePackage.version)} 与根包 ${packageJson.version} 不一致，请执行 pnpm sync-version。`,
    );
  }
}

for (const entry of coreEntries) {
  const source = await readFile(entry, 'utf8');
  const encodedVersion = JSON.stringify(packageJson.version);
  const hasTelemetryVersion =
    source.includes(`sdk_version:${encodedVersion}`) ||
    source.includes(`"sdk_version":${encodedVersion}`);
  if (!hasTelemetryVersion) {
    throw new Error(`${entry} 未包含根包版本 ${packageJson.version}，请检查 SDK 版本注入。`);
  }
}

console.log(`workspace 与 SDK 产物版本均与根 package.json 一致：${packageJson.version}`);
