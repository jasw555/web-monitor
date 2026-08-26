import { err, isAbortError, ok, toTrackerError, type TrackerError } from './errors';
import type { ReportEvent, Result } from './types';

/** 单批传输所需的服务端地址和 app 标识。 */
export interface TransportOptions {
  readonly reportUrl: string;
  readonly appId: string;
}

/**
 * 发送单批事件，优先 Beacon，失败后降级到可取消 fetch。
 *
 * Beacon 返回 `true` 只代表浏览器接受了数据，不代表服务端已经处理；返回 `false` 或
 * 当前环境没有 Beacon 时才使用 fetch。fetch 会检查 HTTP 状态，并把取消、网络异常和
 * 非 2xx 响应转换为 `TrackerError`。
 * 时间复杂度：O(n)，n 为批次内事件数量；网络耗时不计入 CPU 复杂度。
 */
export async function sendBatch(
  options: TransportOptions,
  events: readonly ReportEvent[],
  signal: AbortSignal,
): Promise<Result<void, TrackerError>> {
  if (signal.aborted) {
    return err(toTrackerError('ABORTED', '上报请求已取消'));
  }

  let body: string;
  try {
    body = JSON.stringify({ app_id: options.appId, events });
  } catch (cause: unknown) {
    return err(toTrackerError('NETWORK_ERROR', '上报数据无法序列化', cause));
  }
  if (tryBeacon(options.reportUrl, body)) {
    return ok(undefined);
  }

  let fetchFunction: typeof fetch | undefined;
  try {
    fetchFunction = globalThis.fetch;
  } catch {
    fetchFunction = undefined;
  }
  if (typeof fetchFunction !== 'function') {
    return err(toTrackerError('UNSUPPORTED_TRANSPORT', '当前环境不支持 Beacon 或 fetch'));
  }

  try {
    const response = await fetchFunction(options.reportUrl, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json' },
      keepalive: true,
      signal,
    });
    if (!response.ok) {
      return err(toTrackerError('NETWORK_ERROR', `上报接口返回 HTTP ${response.status}`));
    }
    return ok(undefined);
  } catch (cause: unknown) {
    if (isAbortError(cause)) {
      return err(toTrackerError('ABORTED', '上报请求已取消', cause));
    }
    return err(toTrackerError('NETWORK_ERROR', '上报请求失败', cause));
  }
}

function tryBeacon(reportUrl: string, body: string): boolean {
  let navigatorObject: Navigator | undefined;
  try {
    navigatorObject = globalThis.navigator;
  } catch {
    navigatorObject = undefined;
  }
  try {
    if (!navigatorObject || typeof navigatorObject.sendBeacon !== 'function') {
      return false;
    }
    const blob = typeof Blob === 'function' ? new Blob([body], { type: 'application/json' }) : body;
    return navigatorObject.sendBeacon(reportUrl, blob);
  } catch {
    return false;
  }
}
