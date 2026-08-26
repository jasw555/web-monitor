# Changelog

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，版本遵循语义化版本。

## [0.1.0] - 2026-08-25

### Added

- 建立 pnpm + Turborepo Monorepo；
- 发布包 `@jasw/web-monitor` 及 core、error、performance、action、pv、utils 子路径；
- 实现 Result 错误模型、会话采样、ContextManager、QueueManager 和可取消批量上报；
- 实现 Beacon/fetch 传输降级与 hidden 页面立即 flush；
- 实现四个内置采集插件；
- 增加 Vitest + happy-dom 测试、90% 覆盖率门槛、ESLint、Prettier、Husky 与 commitlint；
- 增加 README、贡献指南、安全说明、GitHub CI 和 gzip 体积检查。

### Changed

- 将公开包名统一为 `@jasw/web-monitor`，并补齐 GitHub 仓库、问题反馈和发布元数据；
- 为 Tracker、队列、上下文、传输层、插件和工具补充面向维护者的 JSDoc，重点说明状态边界、隐私取舍和时间复杂度；
- README 增加应用层初始化、React/Vue 接入、后端协议、生命周期和注释约定说明。

### Fixed

- 恢复离线队列时，异常的 `requestIdleCallback` 会退回定时器，不再阻塞初始化；
- 修复 fallback 定时器误用 `cancelIdleCallback`、PerformanceObserver 清理和空 referrer URL 处理；
- 加强持久化事件校验和非标准 rejection reason 的兜底信息。
