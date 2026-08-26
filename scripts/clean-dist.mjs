/** 清理根目录构建产物，供 clean 脚本在各 workspace 清理后执行。 */
import { rm } from 'node:fs/promises';
import { resolve } from 'node:path';

await rm(resolve(process.cwd(), 'dist'), { recursive: true, force: true });
