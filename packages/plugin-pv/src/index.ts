/**
 * 记录首次页面浏览和单页应用路由变化。
 *
 * 只复制 core 的最小接口，保留零运行时依赖；URL 过滤规则在本文件内就地实现。
 */
/** 传给 Tracker.report 的最小事件结构。 */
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

/** 与 core 错误形状兼容的插件错误。 */
export interface TrackerError {
  readonly code: string;
  readonly message: string;
  readonly cause?: unknown;
}

/** 与 core.Result 兼容的同步上报结果。 */
export type ReportResult =
  | { readonly ok: true; readonly value: void }
  | { readonly ok: false; readonly error: TrackerError };

/** 插件接入 Tracker 的上下文；监听器由 Tracker 统一回收。 */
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

type HistoryMethodName = 'pushState' | 'replaceState';
type HistoryMethod = (...args: never[]) => unknown;
const HISTORY_NEXT = Symbol.for('jasw.tracker.history.next');
const SENSITIVE_KEY = /password|token|secret|authorization|api[_-]?key/i;
const URL_PARAMETER = /([?&#])([^?&#=\s]+)=([^&#\s]+)/gi;

interface HistoryWrapper extends HistoryMethod {
  [HISTORY_NEXT]?: HistoryMethod;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * 对当前页面地址做最小脱敏。PV 包保持零运行时依赖，因此这里保留一份小实现；
 * 具体规则与 core/utils 一致，替换键名中包含敏感关键词的参数值。
 */
function filterUrl(value: string): string {
  try {
    const parsed = new URL(value, window.location.href);
    for (const [key] of parsed.searchParams) {
      if (SENSITIVE_KEY.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    const queryIndex = parsed.hash.indexOf('?');
    const hashQuery = queryIndex >= 0 ? parsed.hash.slice(queryIndex + 1) : parsed.hash.slice(1);
    if (hashQuery.includes('=')) {
      const params = new URLSearchParams(hashQuery);
      for (const [key] of params) {
        if (SENSITIVE_KEY.test(key)) params.set(key, '[REDACTED]');
      }
      parsed.hash =
        queryIndex >= 0
          ? `${parsed.hash.slice(0, queryIndex + 1)}${params.toString()}`
          : `#${params.toString()}`;
    }
    return parsed.href;
  } catch {
    return redactUrlText(value);
  }
}

function redactUrlText(value: string): string {
  return value.replace(URL_PARAMETER, (parameter, prefix: string, encodedKey: string) => {
    let key = encodedKey;
    try {
      key = decodeURIComponent(encodedKey);
    } catch {
      // 非法转义仍按原始键检查。
    }
    return SENSITIVE_KEY.test(key) ? `${prefix}${encodedKey}=%5BREDACTED%5D` : parameter;
  });
}

function currentUrl(): string {
  try {
    return filterUrl(window.location.href);
  } catch {
    return '';
  }
}

function safeReferrer(): string {
  if (typeof document === 'undefined') {
    return '';
  }
  const referrer = document.referrer;
  return referrer.length > 0 ? filterUrl(referrer) : '';
}

/**
 * 将一次页面浏览交给 Tracker。插件不直接触碰传输层，失败时只放弃本次记录，
 * 不能让路由切换因为监控逻辑中断。
 */
function reportSafely(context: PluginContext, url: string, navigationType: string): void {
  try {
    context.report({
      event_type: 'pv',
      payload: {
        page_url: url,
        referrer: safeReferrer(),
        navigation_type: navigationType,
      },
    });
  } catch {
    // 这里只放弃当前 PV，不让监控异常打断路由。
  }
}

/**
 * 采集首次页面浏览与 SPA 路由页面浏览。
 *
 * 以最近一次经脱敏的 URL 做 O(1) 去重，并包装 History API，而不是为框架注入适配器；
 * cleanup 只恢复仍由本插件持有的函数引用。
 */
export class PVPlugin implements TrackerPlugin {
  public readonly name = 'pv';

  /** 安装首次 PV、路由事件和 bfcache 恢复监听；同一实例重复 apply 时复用 cleanup。 */
  public apply(context: PluginContext): void | (() => void) {
    if (typeof window === 'undefined') {
      return (): void => undefined;
    }

    const cleanups: Array<() => void> = [];
    let lastUrl = '';
    let active = true;

    const record = (navigationType: string, force = false): void => {
      if (!active) return;
      const url = currentUrl();
      if (!force && url === lastUrl) return;
      lastUrl = url;
      reportSafely(context, url, navigationType);
    };

    record('initial');

    const onRoute = (navigationType: string): void => {
      record(navigationType);
    };

    const restoreHistory = this.patchHistory(onRoute);
    if (restoreHistory) {
      cleanups.push(restoreHistory);
    }

    const onPopState: EventListener = () => onRoute('pop_state');
    const onHashChange: EventListener = () => onRoute('hash_change');
    const onPageShow: EventListener = (event) => {
      if (isRecord(event) && event.persisted === true) {
        // bfcache 恢复代表一次新的可见访问，即使 URL 未变化也记录一条 PV。
        record('bfcache_restore', true);
      }
    };

    try {
      cleanups.push(context.addListener(window, 'popstate', onPopState));
      cleanups.push(context.addListener(window, 'hashchange', onHashChange));
      cleanups.push(context.addListener(window, 'pageshow', onPageShow));
    } catch {
      // 首个 PV 已经记录；宿主不支持路由事件时保留这一部分能力。
    }

    let cleaned = false;
    return (): void => {
      if (cleaned) return;
      cleaned = true;
      active = false;
      for (const remove of cleanups.splice(0)) {
        try {
          remove();
        } catch {
          // 某个监听器清理失败时继续处理剩余监听器。
        }
      }
      lastUrl = '';
    };
  }

  /**
   * 在现有 History 包装链上增加一层，并在 cleanup 时只移除本插件自己的那一层。
   * 这样不会覆盖路由库或其他监控插件后来安装的包装器；遍历包装链为 O(w)，w 为层数。
   */
  private patchHistory(onRoute: (navigationType: string) => void): (() => void) | null {
    if (typeof history === 'undefined') {
      return null;
    }

    const originals: Partial<Record<HistoryMethodName, HistoryMethod>> = {};
    const wrappers: Partial<Record<HistoryMethodName, HistoryWrapper>> = {};
    let active = true;

    for (const methodName of ['pushState', 'replaceState'] as const) {
      let original: HistoryMethod;
      try {
        original = history[methodName] as unknown as HistoryMethod;
      } catch {
        continue;
      }
      if (typeof original !== 'function') {
        continue;
      }

      originals[methodName] = original;
      const navigationType = methodName === 'pushState' ? 'push_state' : 'replace_state';
      const wrapped = ((...args: never[]): void => {
        const next = wrapped[HISTORY_NEXT] ?? original;
        next.apply(history, args);
        if (active) onRoute(navigationType);
      }) as HistoryWrapper;
      wrapped[HISTORY_NEXT] = original;
      try {
        history[methodName] = wrapped as unknown as History[typeof methodName];
        wrappers[methodName] = wrapped;
      } catch {
        // History 方法不可写时，仍保留首次 PV、popstate 和 hashchange 采集。
      }
    }

    return (): void => {
      active = false;
      for (const methodName of ['pushState', 'replaceState'] as const) {
        const original = originals[methodName];
        const wrapped = wrappers[methodName];
        if (!original || !wrapped) continue;
        let current: HistoryMethod;
        try {
          current = history[methodName] as unknown as HistoryMethod;
        } catch {
          continue;
        }
        if (current === wrapped) {
          history[methodName] = (wrapped[HISTORY_NEXT] ?? original) as History[typeof methodName];
          continue;
        }
        let node = asHistoryWrapper(current);
        const visited = new Set<HistoryMethod>();
        while (node && !visited.has(node)) {
          visited.add(node);
          const next = node[HISTORY_NEXT];
          if (next === wrapped) {
            node[HISTORY_NEXT] = wrapped[HISTORY_NEXT] ?? original;
            break;
          }
          node = asHistoryWrapper(next);
        }
      }
    };
  }
}

function asHistoryWrapper(value: unknown): HistoryWrapper | null {
  return typeof value === 'function' ? (value as HistoryWrapper) : null;
}

export default PVPlugin;
