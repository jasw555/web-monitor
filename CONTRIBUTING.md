# 贡献指南

感谢你为 `@jasw/web-monitor` 提交改进。请先阅读本文件，再创建 Issue 或 Pull Request。

## 开发环境

- Node.js 24（最低 22.13，pnpm 11.18 的运行要求）；
- pnpm 11.18；
- 推荐使用 VS Code，并启用项目的 TypeScript、ESLint、Prettier 插件。

安装依赖并运行完整检查：

```bash
pnpm install
pnpm typecheck
pnpm lint
pnpm test:coverage
pnpm build
pnpm package:lint
```

## 目录约定

- `packages/core`：Tracker、协议、队列、上下文与传输；
- `packages/plugin-*`：错误、性能、行为、PV、网络五个独立插件 workspace；
- `packages/utils`：无副作用纯工具函数与安全存储访问封装；
- `packages/test`：happy-dom 单元测试与跨包兼容测试。

SDK 运行时禁止新增第三方依赖。测试、构建和代码质量工具放在 devDependencies。

监控后台、服务端、演示、共享接口与浏览器测试位于独立工程 `web-monitor-platform`。平台通过 SDK 安装包接入，不引用本仓库的源码路径；各工程独立安装、构建和验证。网络插件说明见 [网络监控接入](./docs/network.md)。

## 编码要求

1. TypeScript 必须通过 `strict: true`，禁止 `any`；
2. 公共接口和复杂算法必须补充 JSDoc，写明设计意图和时间复杂度；
3. 外部网络、存储、浏览器 API 和用户回调必须在边界处捕获异常；
4. 同步业务错误使用 `Result<T, E>`，异步上报必须接受 AbortSignal 且不得产生未处理 rejection；
5. 插件只能通过 `apply(context)` 注册监听器，并返回可重复调用的 cleanup；
6. 协议新增字段使用 `snake_case`，并同步更新 README 的请求示例。

插件每次 `apply(context)` 都必须创建独立的监听器与 cleanup 状态，不能把某次应用的可变状态保存在插件对象上。这样同一个插件对象可以安全注册到多个 `Tracker`，任意关闭顺序也不会遗留或复活全局监听器。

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

core、utils 与五个内置插件全部纳入统一覆盖率统计，lines、functions、statements、branches 四项总体覆盖率均不得低于 90%。若修改协议、生命周期或插件行为，请同步更新 CHANGELOG 和 README。

涉及浏览器 API 的修改还需运行 `pnpm test:browser`。首次运行用 `pnpm exec playwright install chromium` 安装测试浏览器；也可设置 `PLAYWRIGHT_CHANNEL=chrome` 或 `msedge` 使用已安装的浏览器。测试只访问本地 fixture 与接收器，结果保存在 `.local/playwright`。CI 安装 Chromium 后执行同一套测试。

## 发布

发布只由拥有 `@jasw` scope 权限的维护者执行。版本准备、质量检查、tarball 审计、GitHub 推送、npm 发布和发布后验证统一记录在 [RELEASING.md](./RELEASING.md)。

不要把 npm token、真实环境变量、构建缓存或项目级 `.npmrc` 提交到 Git。
