/**
 * 把浏览器的全局错误转换成 Tracker 事件。
 *
 * 下面只复制 core 的最小接口，不建立运行时依赖；因此单独引入这个插件时，
 * 仍然可以由宿主决定使用哪一个 Tracker 实例。
 */
/** 传给 Tracker.report 的最小事件结构。 */
export interface EventInput {
  readonly event_type: string;
  readonly payload?: Record<string, unknown>;
  readonly tags?: Record<string, unknown>;
  readonly extra?: Record<string, unknown>;
}

/** 插件可以观察到的结构化错误。 */
export interface TrackerError {
  readonly code: string;
  readonly message: string;
  readonly cause?: unknown;
}

/** 与 core.Result 兼容的同步上报结果。 */
export type ReportResult =
  | { readonly ok: true; readonly value: void }
  | { readonly ok: false; readonly error: TrackerError };

/**
 * 插件接入 Tracker 的上下文。
 * `addListener` 返回的函数可以手动调用，也会在 Tracker 关闭时统一调用。
 */
export interface PluginContext {
  readonly report: (input: EventInput) => ReportResult;
  readonly addListener: (
    target: EventTarget,
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: AddEventListenerOptions | boolean,
  ) => () => void;
}

/** 这里复制 core 的最小插件契约，保持子路径类型独立。 */
export interface TrackerPlugin {
  readonly name: string;
  apply(context: PluginContext): void | (() => void);
}

interface ErrorLike {
  readonly name?: unknown;
  readonly message?: unknown;
  readonly stack?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asErrorLike(value: unknown): ErrorLike | null {
  if (value instanceof Error) {
    return value;
  }

  if (!isRecord(value)) {
    return null;
  }

  return value;
}

function safeString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }

  if (value === null || value === undefined) {
    return undefined;
  }

  try {
    return String(value);
  } catch {
    return '[unserializable]';
  }
}

/** 将 Error、字符串或任意 rejection reason 归一为可序列化字段。 */
function errorPayload(value: unknown): Record<string, unknown> {
  const error = asErrorLike(value);
  if (error) {
    const payload: Record<string, unknown> = {};
    const name = safeString(error.name);
    const message = safeString(error.message);
    const stack = safeString(error.stack);
    if (name) payload.name = name;
    if (message) payload.message = message;
    if (stack) payload.stack = stack;
    return Object.keys(payload).length > 0 ? payload : { message: '[unknown error]' };
  }

  const message = safeString(value);
  return message ? { message } : { message: '[unknown error]' };
}

/** source 可能来自资源加载错误，同样按 query key 做脱敏。 */
function filterSourceUrl(value: string): string {
  try {
    const parsed = new URL(value);
    for (const [key] of parsed.searchParams) {
      if (/password|token|secret/i.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return parsed.toString();
  } catch {
    return value.replace(/([?&](?:password|token|secret)=[^&#]*)/gi, (part) => {
      const key = part.slice(0, part.indexOf('=') + 1);
      return `${key}[REDACTED]`;
    });
  }
}

function reportSafely(context: PluginContext, payload: Record<string, unknown>): void {
  try {
    context.report({ event_type: 'error', payload });
  } catch {
    // 监控代码出错时，页面原有的错误处理仍然要继续。
  }
}

/**
 * 捕获全局脚本错误与未处理 Promise 拒绝。
 *
 * `window.onerror` 还能收到脚本、资源加载错误；`unhandledrejection` 覆盖异步
 * Promise。两个处理器都保留宿主原有行为，关闭时恢复原处理器。
 * 安装和卸载为 O(1)，单次事件处理成本主要取决于错误堆栈长度。
 */
export class ErrorPlugin implements TrackerPlugin {
  public readonly name = 'error';

  private cleanup: (() => void) | null = null;

  /** 安装全局错误监听器；同一插件实例重复 apply 时复用已有 cleanup。 */
  public apply(context: PluginContext): void | (() => void) {
    if (this.cleanup) {
      return this.cleanup;
    }

    if (typeof window === 'undefined') {
      const noop = (): void => undefined;
      this.cleanup = noop;
      return noop;
    }

    const previousOnError = window.onerror;

    const onError: OnErrorEventHandler = (
      message,
      source,
      lineNumber,
      columnNumber,
      error,
    ): boolean | void => {
      try {
        const payload = errorPayload(error ?? message);
        const sourceText = safeString(source);
        if (sourceText) payload.source = filterSourceUrl(sourceText);
        if (typeof lineNumber === 'number') payload.line_number = lineNumber;
        if (typeof columnNumber === 'number') payload.column_number = columnNumber;
        if (!payload.message) {
          const messageText = safeString(message);
          if (messageText) payload.message = messageText;
        }
        reportSafely(context, payload);
      } catch {
        // 组装失败时仍继续调用页面原有的 onerror。
      }

      if (typeof previousOnError === 'function') {
        try {
          return previousOnError.call(window, message, source, lineNumber, columnNumber, error);
        } catch {
          return false;
        }
      }

      return false;
    };

    window.onerror = onError;

    const onUnhandledRejection: EventListener = (event) => {
      try {
        if (!isRecord(event)) {
          return;
        }

        const reason = event.reason;
        const payload = errorPayload(reason);
        payload.reason = safeString(reason) ?? '[unknown reason]';
        reportSafely(context, payload);
      } catch {
        // reason 结构异常时跳过这次 rejection。
      }
    };

    let removeRejectionListener: () => void = () => undefined;
    try {
      removeRejectionListener = context.addListener(
        window,
        'unhandledrejection',
        onUnhandledRejection,
      );
    } catch {
      // 监听器不可用时保留 onerror 这一条采集路径。
    }

    const cleanup = (): void => {
      if (window.onerror === onError) {
        window.onerror = previousOnError;
      }
      try {
        removeRejectionListener();
      } catch {
        // 移除失败也不影响恢复 onerror。
      }
      this.cleanup = null;
    };

    this.cleanup = cleanup;
    return cleanup;
  }
}

export default ErrorPlugin;
