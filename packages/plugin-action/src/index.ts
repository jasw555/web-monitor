/**
 * 采集低敏感度的点击和路由动作。
 *
 * 接口采用与 core 兼容的最小定义，插件可以单独发布和按需引入，不必携带 core 的运行时代码。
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

/** 插件接入 Tracker 的上下文，监听器由 Tracker 统一回收。 */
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

type HistoryAction = 'push_state' | 'replace_state';

type HistoryMethodName = 'pushState' | 'replaceState';
type HistoryMethod = (...args: never[]) => unknown;
const HISTORY_NEXT = Symbol.for('jasw.tracker.history.next');
const SENSITIVE_KEY = /password|token|secret|authorization|api[_-]?key/i;
const URL_PARAMETER = /([?&#])([^?&#=\s]+)=([^&#\s]+)/gi;
const SAFE_MONITOR_ID = /^[A-Za-z][A-Za-z0-9:_-]{0,63}$/;

interface HistoryWrapper extends HistoryMethod {
  [HISTORY_NEXT]?: HistoryMethod;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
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
    return undefined;
  }
}

/**
 * 对路由 URL 做最小脱敏。插件包保持独立，因此这里保留一份很小的实现，避免
 * 为按需引入 ActionPlugin 的应用增加 core 运行时依赖。参数数量为 q 时为 O(q)。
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

/**
 * 提取点击目标的低敏感摘要：最多向上找 6 层，只自动读取标签名。
 * DOM id/class 可能由邮箱、手机号等业务数据动态生成，因此默认不上传；需要聚合点击目标时，
 * 由应用显式提供不含个人信息的 `data-monitor-id`。时间复杂度 O(1)，最多检查 6 个祖先。
 */
function readAttribute(target: Record<string, unknown>, name: string): string | undefined {
  if (typeof target.getAttribute !== 'function') return undefined;
  try {
    return safeString(Reflect.apply(target.getAttribute, target, [name]));
  } catch {
    return undefined;
  }
}

function hasAttribute(target: Record<string, unknown>, name: string): boolean {
  if (typeof target.hasAttribute !== 'function') return false;
  try {
    return Reflect.apply(target.hasAttribute, target, [name]) === true;
  } catch {
    return false;
  }
}

function elementDetails(target: EventTarget | null): JsonObject | null {
  let current: unknown = target;
  let depth = 0;
  let details: JsonObject | null = null;
  while (current && depth < 6) {
    if (isRecord(current)) {
      if (hasAttribute(current, 'data-monitor-ignore')) return null;
      const tagName = safeString(current.tagName);
      if (tagName && !details) {
        const monitorId = readAttribute(current, 'data-monitor-id');
        details = {
          target_tag: tagName.toLowerCase(),
          ...(monitorId && SAFE_MONITOR_ID.test(monitorId) ? { target_monitor_id: monitorId } : {}),
        };
      }
      current = current.parentElement;
    } else {
      break;
    }
    depth += 1;
  }
  return details ?? {};
}

function reportSafely(context: PluginContext, payload: JsonObject): void {
  try {
    context.report({ event_type: 'action', payload });
  } catch {
    // 点击本身已经发生，监控失败时直接放弃这条动作记录。
  }
}

/**
 * 采集点击与 SPA 路由动作。
 *
 * 使用一个 click 事件代理和 History 包装器，避免给每个 DOM 节点注册监听器。
 * 安装成本为 O(1)，单次点击最多向上遍历 6 层元素。
 */
export class ActionPlugin implements TrackerPlugin {
  public readonly name = 'action';

  /** 安装 click、History API、popstate 和 hashchange 监听器。 */
  public apply(context: PluginContext): void | (() => void) {
    if (typeof window === 'undefined') {
      return (): void => undefined;
    }

    const cleanups: Array<() => void> = [];
    let active = true;
    const onClick: EventListener = (event) => {
      try {
        if (!active) return;
        const click = event as MouseEvent;
        const details = elementDetails(click.target);
        if (details === null) return;
        reportSafely(context, {
          action_type: 'click',
          route_url: currentUrl(),
          ...details,
        });
      } catch {
        // 目标节点结构不完整时跳过本次点击。
      }
    };

    try {
      cleanups.push(context.addListener(window, 'click', onClick, true));
    } catch {
      // 没有 click 事件能力时，仍尝试保留 History 采集。
    }

    const restoreHistory = this.patchHistory(context);
    if (restoreHistory) {
      cleanups.push(restoreHistory);
    }

    const onPopState: EventListener = () => {
      if (!active) return;
      reportSafely(context, {
        action_type: 'navigation',
        navigation_type: 'pop_state',
        route_url: currentUrl(),
      });
    };
    const onHashChange: EventListener = () => {
      if (!active) return;
      reportSafely(context, {
        action_type: 'navigation',
        navigation_type: 'hash_change',
        route_url: currentUrl(),
      });
    };
    try {
      cleanups.push(context.addListener(window, 'popstate', onPopState));
      cleanups.push(context.addListener(window, 'hashchange', onHashChange));
    } catch {
      // 部分宿主没有这两个事件；click 和 History 仍可独立工作。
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
          // 继续清理其余监听器。
        }
      }
    };
  }

  /**
   * 在已有 History 包装链上插入一层。cleanup 只移除本插件的节点，避免覆盖路由库
   * 或其他监控插件后来安装的包装器。
   */
  private patchHistory(context: PluginContext): (() => void) | null {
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
      const action: HistoryAction = methodName === 'pushState' ? 'push_state' : 'replace_state';
      const wrapped = ((...args: never[]): void => {
        const next = wrapped[HISTORY_NEXT] ?? original;
        next.apply(history, args);
        if (!active) return;
        reportSafely(context, {
          action_type: 'navigation',
          navigation_type: action,
          route_url: currentUrl(),
        });
      }) as HistoryWrapper;
      wrapped[HISTORY_NEXT] = original;
      try {
        history[methodName] = wrapped as unknown as History[typeof methodName];
        wrappers[methodName] = wrapped;
      } catch {
        // History 方法不可写时只跳过 push/replace 采集。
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

export default ActionPlugin;
