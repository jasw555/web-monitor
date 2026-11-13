# 网络监控接入

`NetworkPlugin` 是可选插件，观察页面中安装插件后发起的 fetch/XHR。请使用包含 `@jasw/web-monitor/network` 入口的版本。

```ts
import { Tracker } from '@jasw/web-monitor';
import { NetworkPlugin } from '@jasw/web-monitor/network';

const tracker = new Tracker();
tracker.setTags({ env: 'production' });
tracker.use(
  new NetworkPlugin({
    slowThresholdMs: 3000,
    unresponsiveThresholdMs: 15000,
    ignoreUrls: ['/health', /\/stream\//],
  }),
);
tracker.init({
  appId: 'your-app',
  reportUrl: 'https://monitor.example.com/v1/track/events',
  sampleRate: 1,
});
```

| 场景                                         | 分类                     |
| -------------------------------------------- | ------------------------ |
| 达到慢请求阈值                               | 异常：慢请求             |
| 达到无响应阈值且仍未返回                     | 异常：持续无响应         |
| XHR timeout、明确 TimeoutError、HTTP 408/504 | 错误：超时               |
| 其他 HTTP 4xx/5xx                            | 错误：HTTP 错误          |
| fetch 拒绝或 XHR error                       | 错误：网络失败           |
| 用户主动取消                                 | 已取消，不计入接口错误率 |
| opaque 响应无法读取状态                      | 不可判定                 |

监控不会设置业务超时、替换 AbortSignal 或主动取消请求；等待时间长不能单独证明请求超时。Fetch 计时至响应头返回，XHR 计时至请求结束，流式接口建议用 `ignoreUrls` 排除。

上报事件 `event_type` 为 `network`。payload 包含 `request_id`、`url`、`method`、`transport`、`started_at`、`duration_ms`、`phase`、`outcome`、`status_code`、`timing_scope` 和阈值。阶段为 `slow` / `unresponsive` / `complete`，每个请求最多产生三个观察事件，接收端应按请求 ID 合并，最终结果优先于中间观察。

不读取请求体、响应体、Cookie 或 Authorization；URL 的敏感参数会脱敏，SDK 内部上报会被排除。浏览器通常无法区分 DNS、断网和 CORS 拒绝；后台节流可能推迟阈值事件。插件不覆盖 worker、iframe 的独立上下文。

SDK 会自动排除自身上报。上报进行期间，使用完全相同接收 URL 的业务请求也会被忽略；请求完成或取消后恢复采集，因此业务接口应与监控接收端使用不同 URL。

配套后台位于独立工程 `web-monitor-platform`。SDK 不依赖该工程，也可以连接遵循上报协议的其他服务。
