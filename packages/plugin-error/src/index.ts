import { filterUrl, redactUrlText } from '@jasw/tracker-sdk-utils';

/**
 * 把浏览器的全局错误转换成 Tracker 事件。
 *
 * 子路径仅声明所需的最小插件契约，避免引入 core 运行时代码。
 */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | readonly JsonValue[];
export interface JsonObject {
  [key: string]: JsonValue;
}

export interface EventInput {
  readonly event_type: string;
  readonly payload?: JsonObject;
  readonly tags?: JsonObject;
  readonly extra?: JsonObject;
}

export interface TrackerError {
  readonly code: string;
  readonly message: string;
  readonly cause?: unknown;
}

export type ReportResult =
  | { readonly ok: true; readonly value: void }
  | { readonly ok: false; readonly error: TrackerError };

export interface PluginContext {
  readonly report: (input: EventInput) => ReportResult;
  readonly addListener: (
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions | boolean,
  ) => () => void;
}

export interface TrackerPlugin {
  readonly name: string;
  apply(context: PluginContext): void | (() => void);
}

interface ErrorLike {
  readonly name?: unknown;
  readonly message?: unknown;
  readonly stack?: unknown;
}

interface ErrorSubscriber {
  readonly context: PluginContext;
  active: boolean;
}

interface ErrorDispatcherState {
  readonly subscribers: Set<ErrorSubscriber>;
  readonly seenResources: Set<string>;
  readonly onError: EventListener;
  readonly onUnhandledRejection: EventListener;
}

const DISPATCHERS = new WeakMap<Window, ErrorDispatcherState>();
const MAX_SEEN_RESOURCES = 256;
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asErrorLike(value: unknown): ErrorLike | null {
  if (value instanceof Error) return value;
  return isRecord(value) ? value : null;
}

function safeString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return undefined;
  try {
    return String(value);
  } catch {
    return '[unserializable]';
  }
}

function filterSourceUrl(value: string): string {
  return filterUrl(value, window.location.href);
}

/** 将 Error、字符串或任意 rejection reason 归一为可序列化字段。 */
function errorPayload(value: unknown): JsonObject {
  const error = asErrorLike(value);
  if (error) {
    const payload: JsonObject = {};
    const name = safeString(error.name);
    const message = safeString(error.message);
    const stack = safeString(error.stack);
    if (name) payload.name = name;
    if (message) payload.message = redactUrlText(message);
    if (stack) payload.stack = redactUrlText(stack);
    return Object.keys(payload).length > 0 ? payload : { message: '[unknown error]' };
  }

  const message = safeString(value);
  return message ? { message: redactUrlText(message) } : { message: '[unknown error]' };
}

function reportSafely(context: PluginContext, payload: JsonObject): void {
  try {
    context.report({ event_type: 'error', payload });
  } catch {
    // 用户回调或宿主 report 异常不得影响页面自己的错误处理。
  }
}

function broadcast(state: ErrorDispatcherState, payload: JsonObject): void {
  for (const subscriber of state.subscribers) {
    if (subscriber.active) reportSafely(subscriber.context, { ...payload });
  }
}

function readResourceUrl(target: Record<string, unknown>): string | undefined {
  return safeString(target.currentSrc) ?? safeString(target.src) ?? safeString(target.href);
}

/**
 * 同一页面生命周期内，相同标签与 URL 的资源错误只上报一次。
 * Set 查询和写入平均为 O(1)，容量固定，避免长生命周期 SPA 无界增长。
 */
function markResourceSeen(state: ErrorDispatcherState, key: string): boolean {
  if (state.seenResources.has(key)) return false;
  if (state.seenResources.size >= MAX_SEEN_RESOURCES) {
    const oldest = state.seenResources.values().next().value as string | undefined;
    if (oldest !== undefined) state.seenResources.delete(oldest);
  }
  state.seenResources.add(key);
  return true;
}

/**
 * 为一个 Window 只安装一组原生监听器，再把事件广播给该页面的 Tracker 实例。
 * 任意关闭顺序都不会恢复出已失效的 handler。事件广播复杂度 O(s)，s 为订阅数。
 */
function ensureDispatcher(targetWindow: Window): ErrorDispatcherState {
  const existing = DISPATCHERS.get(targetWindow);
  if (existing) return existing;

  const subscribers = new Set<ErrorSubscriber>();
  const seenResources = new Set<string>();
  const dispatch = (payload: JsonObject): void => {
    if (DISPATCHERS.get(targetWindow) === state) broadcast(state, payload);
  };

  const onError: EventListener = (event) => {
    try {
      const eventTarget: unknown = event.target;
      if (isRecord(event) && typeof event.message === 'string') {
        const payload = errorPayload(event.error ?? event.message);
        const source = safeString(event.filename);
        if (source) payload.source = filterSourceUrl(source);
        if (typeof event.lineno === 'number') payload.line_number = event.lineno;
        if (typeof event.colno === 'number') payload.column_number = event.colno;
        dispatch(payload);
        return;
      }
      if (eventTarget === targetWindow || !isRecord(eventTarget)) return;
      const tagName = safeString(eventTarget.tagName);
      const resourceUrl = readResourceUrl(eventTarget);
      if (!tagName && !resourceUrl) return;
      const normalizedTag = tagName?.toLowerCase();
      const filteredUrl = resourceUrl ? filterSourceUrl(resourceUrl) : undefined;
      if (!markResourceSeen(state, `${normalizedTag ?? ''}|${filteredUrl ?? ''}`)) return;
      dispatch({
        message: 'Resource failed to load',
        ...(normalizedTag ? { target_tag: normalizedTag } : {}),
        ...(filteredUrl ? { source: filteredUrl } : {}),
      });
    } catch {
      // 非标准 EventTarget 直接忽略。
    }
  };

  const onUnhandledRejection: EventListener = (event) => {
    try {
      if (!isRecord(event)) return;
      const reason = event.reason;
      const payload = errorPayload(reason);
      payload.reason = redactUrlText(safeString(reason) ?? '[unknown reason]');
      dispatch(payload);
    } catch {
      // reason 结构异常时跳过本次 rejection。
    }
  };

  const state = {
    subscribers,
    seenResources,
    onError,
    onUnhandledRejection,
  };
  DISPATCHERS.set(targetWindow, state);
  try {
    targetWindow.addEventListener('error', onError, true);
  } catch {
    // 错误事件能力缺失不影响 Promise rejection 采集。
  }
  try {
    targetWindow.addEventListener('unhandledrejection', onUnhandledRejection);
  } catch {
    // 旧宿主不支持时只跳过 Promise rejection。
  }
  return state;
}

/** 捕获脚本错误、资源加载失败与未处理 Promise 拒绝。 */
export class ErrorPlugin implements TrackerPlugin {
  public readonly name = 'error';

  /** 每次 apply 都创建独立订阅，因此同一个插件对象也能用于多个 Tracker。 */
  public apply(context: PluginContext): void | (() => void) {
    if (typeof window === 'undefined') return (): void => undefined;

    const targetWindow = window;
    const state = ensureDispatcher(targetWindow);
    const subscriber: ErrorSubscriber = { context, active: true };
    state.subscribers.add(subscriber);
    let cleaned = false;

    return (): void => {
      if (cleaned) return;
      cleaned = true;
      subscriber.active = false;
      state.subscribers.delete(subscriber);
      if (state.subscribers.size > 0) return;

      try {
        targetWindow.removeEventListener('error', state.onError, true);
      } catch {
        // 继续移除其他监听器。
      }
      try {
        targetWindow.removeEventListener('unhandledrejection', state.onUnhandledRejection);
      } catch {
        // 清理流程保持幂等。
      }
      DISPATCHERS.delete(targetWindow);
    };
  }
}

export default ErrorPlugin;
