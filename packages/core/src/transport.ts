import { markInternalAbort, registerInternalRequest } from '@jasw/tracker-sdk-utils';
import { err, isAbortError, ok, toTrackerError, type TrackerError } from './errors';
import type { ReportEvent, Result } from './types';

/** 单批传输所需的服务端地址和 app 标识。 */
export interface TransportOptions {
  readonly reportUrl: string;
  readonly appId: string;
  /** 页面隐藏时优先使用 Beacon；普通刷新保持 fetch 的可确认与可取消语义。 */
  readonly preferBeacon?: boolean;
}

/**
 * 发送单批事件：普通刷新优先 fetch，页面隐藏时优先 Beacon。
 *
 * hidden 路径中 Beacon 返回 false/不可用才使用 fetch；普通路径只有 fetch API 不存在
 * 时才尝试 Beacon。一旦 fetch 已发起，失败不会再补发 Beacon，以免取消失效或重复上报。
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
    return err(toTrackerError('INVALID_EVENT', '上报数据无法序列化', cause));
  }
  if (options.preferBeacon === true && tryBeacon(options.reportUrl, body)) {
    return ok(undefined);
  }

  let fetchFunction: typeof fetch | undefined;
  try {
    fetchFunction = globalThis.fetch;
  } catch {
    fetchFunction = undefined;
  }
  if (typeof fetchFunction !== 'function') {
    if (options.preferBeacon !== true && tryBeacon(options.reportUrl, body)) return ok(undefined);
    return err(toTrackerError('UNSUPPORTED_TRANSPORT', '当前环境不支持 Beacon 或 fetch'));
  }

  const releaseInternalRequest = registerInternalRequest(options.reportUrl);
  const onAbort = (): void => {
    markInternalAbort(signal.reason);
    releaseInternalRequest();
  };
  try {
    signal.addEventListener('abort', onAbort, { once: true });
    const requestOptions: RequestInit & { [key: symbol]: boolean } = {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json' },
      keepalive: true,
      signal,
      [Symbol.for('jasw.tracker.internal-request')]: true,
    };
    const response = await fetchFunction(options.reportUrl, requestOptions);
    if (!response.ok) {
      return err(toTrackerError('NETWORK_ERROR', `上报接口返回 HTTP ${response.status}`));
    }
    return ok(undefined);
  } catch (cause: unknown) {
    if (isAbortError(cause)) {
      return err(toTrackerError('ABORTED', '上报请求已取消', cause));
    }
    return err(toTrackerError('NETWORK_ERROR', '上报请求失败', cause));
  } finally {
    signal.removeEventListener('abort', onAbort);
    releaseInternalRequest();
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
    // text/plain;charset=UTF-8 属于 CORS safelisted Content-Type，降低 hidden 阶段预检风险。
    const blob =
      typeof Blob === 'function' ? new Blob([body], { type: 'text/plain;charset=UTF-8' }) : body;
    return navigatorObject.sendBeacon(reportUrl, blob);
  } catch {
    return false;
  }
}
