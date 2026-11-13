# 发布指南

本文档面向 `@jasw/web-monitor` 的维护者，记录从版本准备到 npm 发布验证的完整流程。普通使用者请阅读 [README.md](./README.md)，参与开发请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## 发布原则

本仓库只发布根 SDK 包 `@jasw/web-monitor`，内部 workspace 保持 private。监控后台、服务端和演示已移入独立工程 `web-monitor-platform`，由它单独管理源码和部署，不发布 npm。不要使用递归发布命令。

`pnpm build` / `pnpm build:sdk` 只构建 SDK，根 dist 只存放 SDK。发布前检查 tarball 不含应用、数据库内容或 .local，并确认公开入口的 ESM/CJS 和声明文件完整。新增公开能力必须使用新的版本号发布，并同步更新依赖该包的工程。

- npm 已发布版本不可覆盖；每次发布都必须使用新的语义化版本号；
- 先把对应源码提交并推送到 GitHub，再发布 npm，避免包元数据指向旧代码；
- 发布前必须通过完整质量检查和 tarball 内容预览；
- 不在仓库、项目级 `.npmrc`、日志或命令历史中保存 npm token；
- 生产问题优先通过补丁版本修复，不把 `npm unpublish` 当作常规回滚手段。

## 环境与权限

仓库当前使用 Node.js 24、pnpm 11.18，并发布为 `@jasw` scope 下的公开包。开始前确认工作区、工具和 npm 身份：

```bash
git status --short
node --version
pnpm --version
npm config get registry
npm whoami
```

预期 npm registry 为 `https://registry.npmjs.org/`，`npm whoami` 应输出有 `@jasw/web-monitor` 发布权限的账号。首次使用当前设备时，通过 `npm login` 写入用户级凭据。

## 1. 确定版本

先查看已经发布的版本，再根据变更范围选择 patch、minor 或 major：

```bash
npm view @jasw/web-monitor versions --json
```

使用 pnpm 更新根包版本，但暂不自动创建 Git tag：

```bash
pnpm version patch --no-git-tag-version
pnpm sync-version
```

如果要发布 minor 或 major，将 `patch` 替换为对应级别。`scripts/sync-version.mjs` 会把根版本同步到所有私有 workspace。

随后整理 [CHANGELOG.md](./CHANGELOG.md)：

1. 保留一个空的 `[Unreleased]`；
2. 把本次内容移动到新的版本标题下；
3. 使用实际发布日期；
4. 检查公开 API、协议、兼容性、安全和迁移说明是否完整。

## 2. 运行发布检查

从锁文件安装依赖并执行统一发布检查：

```bash
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm release:check
```

`release:check` 会依次完成：

- workspace 版本同步；
- Prettier 格式检查；
- TypeScript 严格类型检查；
- ESLint；
- Vitest 覆盖率检查；
- ESM/CJS 和类型声明构建；
- SDK 版本一致性检查；
- gzip 体积检查；
- publint 与 Are The Types Wrong；
- 完整依赖安全审计。

任一环节失败都应先修复原因，不要绕过检查直接发布。

## 3. 检查发布包

使用 npm 的 dry-run 查看最终文件和发布元数据：

```bash
npm pack --dry-run --json --ignore-scripts
npm publish --dry-run --access public
```

发布包应只包含：

- `dist/` 下的 ESM、CJS、类型声明和 Source Map；
- `README.md`、`CHANGELOG.md`、`CONTRIBUTING.md`、`RELEASING.md`、`SECURITY.md`；
- `LICENSE`、`.env.example` 和 `package.json`。
- `docs/network.md` 网络插件接入指南。

不得包含源码目录、测试、`coverage`、`.turbo`、真实 `.env`、项目级 `.npmrc`、token 或私钥。`package.json` 中的 `name`、`version`、`repository`、`exports`、`sideEffects` 和 `publishConfig.access` 也应与本次发布一致。

## 4. 提交并推送源码

确认差异后创建 Conventional Commit，并先推送到 GitHub：

```bash
git diff --check
git status --short
git add .
git commit -m "chore(release): v<version>"
git push origin main
```

示例中的版本号必须替换为本次实际版本。推送后确认 GitHub 上的 `main` 已包含版本号、CHANGELOG 和构建配置变更。

## 5. 发布 npm

再次确认身份和本地版本，然后执行正式发布：

```bash
npm whoami
npm pkg get name version
npm publish --access public
```

不要在发布命令中直接拼接 token。CI 发布应优先使用 npm Trusted Publishing（OIDC）；如果使用 GitHub Actions provenance，可执行：

```bash
npm publish --access public --provenance
```

## 6. 发布后验证

Registry 索引可能比上传完成稍晚，先用 npm CLI 核对权威数据：

```bash
npm view @jasw/web-monitor dist-tags version time --json
npm view @jasw/web-monitor@<version> readmeFilename
npm pack @jasw/web-monitor@<version> --dry-run --json --ignore-scripts
```

示例版本号必须替换为实际版本。确认以下内容：

- `latest` 指向新版本；
- tarball 中存在 `README.md` 和所有公开入口；
- `readmeFilename` 返回 `README.md`；
- npm 页面安装命令、仓库地址和 README 正常；
- 在干净项目中可以分别通过 ESM 和 CJS 导入根入口及插件子路径。

验证通过后创建并推送与发布提交对应的 Git tag：

```bash
git tag v<version>
git push origin v<version>
```

## 发布异常处理

- **发布前检查失败**：修复后重新执行完整 `pnpm release:check`；
- **npm publish 失败且版本未写入 Registry**：确认权限、网络和版本后可以重试；
- **版本已经发布但功能有误**：修复后发布新的 patch，必要时用 `npm deprecate` 标记问题版本；
- **npm 页面暂未显示 README**：先以 `npm view ... readmeFilename` 和远程 tarball 为准，等待索引刷新，不要仅为刷新页面重复发版；
- **疑似凭据泄露**：立即撤销 token，检查 Git 历史和 npm 访问记录，并按 [SECURITY.md](./SECURITY.md) 处理。
