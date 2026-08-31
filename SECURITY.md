# 安全与隐私

感谢你帮助改进 `@jasw/web-monitor` 的安全性。

## 报告安全问题

请不要在公开 Issue 中披露可能被利用的漏洞、真实用户数据或完整的采集 payload。对于未公开的安全问题，建议通过 GitHub Security Advisories 联系维护者；如果仓库尚未启用该功能，请先通过维护者 GitHub 主页提供的私下联系方式反馈。

报告中可以包含以下信息：

- 受影响的 SDK 版本和浏览器版本；
- 最小复现步骤或脱敏后的复现仓库；
- 影响范围和可能的利用方式；
- 建议的修复方向。

请在共享日志前移除 token、Cookie、Authorization、用户标识和业务数据。

## SDK 的隐私边界

SDK 默认只采集已注册插件产生的事件，不会因为导入模块而自动注册监听器。默认 URL 会过滤普通 query、SPA hash query 和错误堆栈 URL 中的 `password`、`token`、`secret`、`access_token`、`id_token`、`authorization`、`api_key` 等参数，并将对应值替换为 `[REDACTED]`。

这不是完整的隐私防护措施。接入方仍需负责：

- 不将密码、访问令牌、Cookie 或完整表单内容放入 `payload`、`tags`、`extra`；
- 对服务端收到的字段执行鉴权、限流、校验和二次脱敏；
- 根据所在地区和业务场景完成用户告知、同意与数据保留策略；
- 为跨域上报地址配置最小范围的 CORS 和 CSP `connect-src`；
- 在 `beforeReport` 中过滤不应离开浏览器的数据。

发现隐私泄露时，请按安全问题流程私下报告，不要直接贴出真实数据。

## 依赖与发布安全

项目运行时不依赖第三方包，开发依赖通过 pnpm lockfile 固定。发布 npm 时不要将 npm token、GitHub token 或环境变量文件提交到仓库；CI 发布应使用 GitHub Secrets 或 npm Trusted Publishing（OIDC）。
