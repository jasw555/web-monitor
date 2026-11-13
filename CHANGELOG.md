# Changelog

本文件遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范，版本遵循语义化版本。

## [Unreleased]

## [0.2.0] - 2026-11-13

### Added

- 新增可选 `@jasw/web-monitor/network` 插件，区分慢请求、持续无响应、真实超时、HTTP/网络失败和主动取消，并排除 SDK 内部上报。
- 增加网络插件单元测试与接入说明。
- 增加 `close({ flush: false })` 隐私撤回模式，兼容原数字超时参数，并可升级正在进行的正常关闭。
- PerformancePlugin 新增基于原生交互计数的 INP，以及隐藏页、prerender 和 bfcache 恢复的生命周期处理。
- 增加独立浏览器集成测试，覆盖原生错误、XHR 重入、忽略标记、隐私撤回和网络防递归。

### Changed

- 公共 URL 脱敏与 History 包装能力集中到 utils 子路径，构建通过包自引用复用；保留插件独立业务状态。
- 新增指标与可靠性修复后的四插件组合预算调整为 17 KiB，五插件完整组合仍保持 18 KiB。
- 升级测试工具到已修复安全问题的 Vitest 4，并固定 js-yaml 的兼容修复版本。
- 监控后台、服务端和演示抽离到独立工程 `web-monitor-platform`，本工程专注于 SDK。

- 将维护者发布流程从贡献指南拆分到独立的 `RELEASING.md`，并在 README 中补充项目文档导航。

### Fixed

- 内部上报增加跨入口共享的端点登记，防止第三方 Request 转换丢失标记后持续自采集。
- 按请求代次隔离 XHR 重用与回调重入，修正显式 `signal: null` 的继承语义。
- 错误插件改用原生事件，避免 `window.onerror` 被覆盖时漏报及旧包装链重复分发。
- `data-monitor-ignore` 检查完整祖先路径及开放 Shadow DOM，不再受摘要深度限制。
- 页面隐藏时独立提交未发起的尾部事件，不被普通在途请求阻塞。
- 持久化复用事件序列化及字节数，减少租约写入，保留逐次同步落盘语义。

### Security

- 更新 Vite、Vitest/coverage-v8 与 happy-dom，并为间接依赖配置安全修复版本。

## [0.1.1] - 2026-08-31

### Security

- 阻止 `deepMerge` 处理 `__proto__`、`constructor` 与 `prototype`，避免原型污染；
- 扩展 query、hash 路由和错误堆栈 URL 的凭证脱敏；ActionPlugin 默认不上传可能包含个人信息的 DOM `id/class`，改由应用显式提供受格式约束的 `data-monitor-id`；
- 统一按“键名包含敏感关键词”过滤 `refresh_token`、`client_secret` 等派生凭证字段；
- 将 happy-dom 升级到已修复已知高危漏洞的版本，并将完整依赖审计纳入 CI。

### Changed

- 普通上报改为 fetch 优先，hidden 生命周期使用 Beacon 优先；Beacon 采用 `text/plain` JSON 正文，减少跨域预检依赖；
- 队列同时按事件数量与字节数分批，加入事件/持久化容量、TTL、自动退避重试和多标签页隔离；
- 离线队列使用无歧义 v2 命名空间、实例级 owner 与独立租约，并兼容迁移首版数组快照；
- 离线队列使用显式 `event_id` tombstone 栅栏协调过期 owner 接管，来源删除或读取失败时保守保留标记；
- LCP 采集最终候选值，CLS 按 session window 聚合；
- 覆盖率统计纳入四个插件，同时为 core 设置独立的四项 90% 门槛，并检查 core + 四插件的典型组合 gzip 体积；
- ES2019 构建改用等价的类字段赋值语义，移除重复运行时辅助器，完整组合入口降至 15 KiB 门槛以内；
- 对写入根 `dist` 的 Turbo 构建关闭缓存，避免清理产物后命中无法恢复的跨目录空缓存；
- 开发环境统一到 Node.js 24 / pnpm 11.18。

### Fixed

- 非 JSON-safe 或过大的事件在入队前返回类型化错误，不再永久阻塞后续事件；
- 多 Tracker 的 ErrorPlugin 使用共享订阅管理，反序关闭不再恢复已销毁的处理器；
- 生成 `.d.mts` / `.d.cts` 双类型图，修复 Node16/NodeNext 和 CommonJS 类型解析；
- SDK 上报版本改为从根 package.json 构建注入，并在构建阶段校验一致性；
- Turbo 缓存按子包隔离并包含 sourcemap，clean 不再运行不存在的 workspace 任务。
- 插件安装失败会回滚该安装阶段追加的事件，避免初始化重试产生重复 PV；
- hidden/close 会先收集最终性能指标再刷新，CLS 在多次前后台切换后可提交更新快照；
- 离线孤儿队列只有在目标完整持久化后才删除来源，并保护正在发送的队首批次。
- 插件安装使用暂停网络侧效应的同步事务；失败或重入关闭会同时回滚内存队列与保留缓存，不再发送或恢复未提交事件，也不会取消事务前已在发送的批次；
- `close` 会取消调用方可控的旧 flush，再执行具有独立超时的最终刷新；
- `PluginContext.addListener` 一次性快照 listener options，并补偿“注册后抛错”与注册期间重入关闭，避免幽灵监听器；
- 过期接管标记只有在确认来源快照已经删除后才核销，避免存储删除异常造成重复恢复。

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
