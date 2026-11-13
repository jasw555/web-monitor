import { filterUrl, observeHistory } from '@jasw/tracker-sdk-utils';

/**
 * 记录首次页面浏览和单页应用路由变化。
 *
 * 保留独立的页面浏览状态；History 包装和 URL 脱敏复用底层工具。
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

/** 复制 core 的最小插件契约，使子路径类型声明保持独立。 */
export interface TrackerPlugin {
  readonly name: string;
  apply(context: PluginContext): void | (() => void);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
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
  return referrer.length > 0 ? filterUrl(referrer, window.location.href) : '';
}

/**
 * 将页面浏览交给 Tracker。插件不直接触碰传输层，上报失败时忽略当前记录，
 * 不影响路由切换。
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
    // 上报失败时忽略当前 PV，不影响路由切换。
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

    cleanups.push(observeHistory(onRoute));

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
}

export default PVPlugin;
