# 贡献指南

感谢你为 `@jasw/web-monitor` 提交改进。请先阅读本文件，再创建 Issue 或 Pull Request。

## 开发环境

- Node.js 20.19+；
- pnpm 10+；
- 推荐使用 VS Code，并启用项目的 TypeScript、ESLint、Prettier 插件。

安装依赖并运行完整检查：

```bash
pnpm install
pnpm typecheck
pnpm lint
pnpm test:coverage
pnpm build
pnpm size
```

## 目录约定

- `packages/core`：Tracker、协议、队列、上下文与传输；
- `packages/plugin-*`：四个独立插件 workspace；
- `packages/utils`：无副作用纯工具函数与安全存储访问封装；
- `packages/test`：happy-dom 单元测试与跨包兼容测试。

运行时禁止新增第三方依赖。测试、构建和代码质量工具必须放在 devDependencies。

## 编码要求

1. TypeScript 必须通过 `strict: true`，禁止 `any`；
2. 公共接口和复杂算法必须补充 JSDoc，写明设计意图和时间复杂度；
3. 外部网络、存储、浏览器 API 和用户回调必须在边界处捕获异常；
4. 同步业务错误使用 `Result<T, E>`，异步上报必须接受 AbortSignal 且不得产生未处理 rejection；
5. 插件只能通过 `apply(context)` 注册监听器，并返回可重复调用的 cleanup；
6. 协议新增字段使用 `snake_case`，并同步更新 README 的请求示例。

同一个插件对象不要同时交给多个 `Tracker` 实例。插件会在实例字段中保存监听器和清理状态；需要多实例测试或微前端隔离时，为每个 Tracker 创建新的插件实例。

### 注释与文档

注释优先解释设计原因和边界，而不是把代码逐行翻译成中文。以下位置应保留清晰的 JSDoc：

- 对外导出的类、函数、类型和插件契约；
- 队列状态、History 包装链、bfcache 去重等不容易从调用处看懂的逻辑；
- 浏览器能力降级、隐私过滤和异常恢复路径。

复杂算法请注明时间复杂度；如果实现很直观，短注释即可，不需要为每个 `if` 添加模板化说明。

## 新增插件

插件需要实现：

```ts
interface TrackerPlugin {
  readonly name: string;
  apply(context: PluginContext): void | (() => void);
}
```

请确保：

- 能力检测失败时安全跳过；
- 不读取不必要的用户输入或敏感内容；
- 事件通过 `context.report` 进入统一采样、脱敏和队列；
- cleanup 恢复被包装的全局 API；
- 为正常路径、能力缺失、异常和 cleanup 编写测试。

## 提交信息

提交信息必须遵循 Conventional Commits，例如：

```text
feat(core): add session context rotation
fix(performance): deduplicate bfcache entries
test(queue): cover timeout sent count
docs(readme): clarify beacon fallback
```

提交前 Husky 会自动执行 lint-staged 和 commitlint。不要提交 `dist`、`coverage`、日志或本地环境文件。

## Pull Request

PR 描述应包含：

- 变更动机和行为边界；
- 公开 API 或协议是否变化；
- 测试与验证命令及结果；
- 包体积变化（如涉及构建）；
- 兼容性和隐私影响。

核心模块的 lines、functions、statements、branches 覆盖率不得低于 90%。若修改协议、生命周期或插件行为，请同步更新 CHANGELOG 和 README。

## 发布流程

### 首次创建 GitHub 仓库

根包的公开仓库地址配置为 `https://github.com/jasw555/web-monitor`。如果实际仓库名称不同，请同时修改根 `package.json` 的 `repository`、`homepage` 和 `bugs` 字段。

当前工作区不包含 Git 历史时，可以在 GitHub 创建一个空仓库后执行：

```bash
git init
git add .
git commit -m "feat: initialize web monitor sdk"
git branch -M main
git remote add origin https://github.com/jasw555/web-monitor.git
git push -u origin main
```

不要把 npm token、环境变量文件或构建缓存提交到 Git；`.gitignore` 已忽略 `dist`、`coverage`、`.env*` 和依赖目录。

### 发布 npm

`@jasw/web-monitor` 是 scoped public package。发布账号必须拥有 `@jasw` scope；`publishConfig.access` 已设置为 `public`，但仍建议显式检查登录身份：

```bash
npm login
npm whoami                         # 应显示 jasw
npm view @jasw/web-monitor         # 确认包名可用或查看已发布版本
```

发布前执行完整检查和打包预览：

```bash
pnpm sync-version
pnpm typecheck
pnpm lint
pnpm test:coverage
pnpm build
pnpm pack --dry-run
npm publish --dry-run --access public
```

确认 `pnpm pack --dry-run` 只包含 `dist`、`.env.example`、README、CHANGELOG、CONTRIBUTING、SECURITY 和 LICENSE 后再发布：

```bash
npm publish --access public
```

在支持 npm provenance 的 GitHub Actions 中，可以将命令改为 `npm publish --access public --provenance`。不要把 Automation Token 写入仓库；CI 中应使用 GitHub Secrets 或 npm Trusted Publishing（OIDC）。已发布版本不能重复上传同一版本号，需先递增根 `package.json` 的 `version`，再运行 `pnpm sync-version`。
