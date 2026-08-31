import { readdir, readFile, writeFile } from 'node:fs/promises';
import { extname, resolve } from 'node:path';

const distRoot = resolve(process.cwd(), 'dist');
const relativeSpecifierPattern = /(['"])(\.{1,2}\/[^'"]+)\1/g;

/**
 * 收集 TypeScript 生成的基础声明文件。
 * 生成文件数量为 n 时，时间复杂度为 O(n)。
 */
async function collectDeclarations(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  const declarations = [];

  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) {
      declarations.push(...(await collectDeclarations(path)));
    } else if (entry.name.endsWith('.d.ts')) {
      declarations.push(path);
    }
  }

  return declarations;
}

/**
 * 为 NodeNext 的 ESM/CJS 类型图补齐显式扩展名。
 * `.mjs` 会解析到同名 `.d.mts`，`.cjs` 会解析到同名 `.d.cts`。
 */
function rewriteRelativeSpecifiers(source, runtimeExtension) {
  return source.replace(relativeSpecifierPattern, (match, quote, specifier) => {
    if (extname(specifier) !== '') {
      return match;
    }

    return `${quote}${specifier}${runtimeExtension}${quote}`;
  });
}

const declarations = await collectDeclarations(distRoot);
if (declarations.length === 0) {
  throw new Error('未找到基础声明文件，请先执行 workspace 构建。');
}

for (const declaration of declarations) {
  const source = await readFile(declaration, 'utf8');
  const basePath = declaration.slice(0, -'.d.ts'.length);

  await Promise.all([
    writeFile(`${basePath}.d.mts`, rewriteRelativeSpecifiers(source, '.mjs'), 'utf8'),
    writeFile(`${basePath}.d.cts`, rewriteRelativeSpecifiers(source, '.cjs'), 'utf8'),
  ]);
}

console.log(`已为 ${declarations.length} 个声明文件生成 ESM/CJS 类型图。`);
