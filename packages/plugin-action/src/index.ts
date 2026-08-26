/**
 * 采集低敏感度的点击和路由动作。
 *
 * 接口采用与 core 兼容的最小定义，插件可以单独发布和按需引入，不必携带 core 的运行时代码。
 */
/** 传给 Tracker.report 的最小事件结构。 */
export interface EventInput {
  readonly event_type: string;
  readonly payload?: Record<string, unknown>;
  readonly tags?: Record<string, unknown>;
  readonly extra?: Record<string, unknown>;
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
  if (!value) {
    return value;
  }

  try {
    const base =
      typeof window !== 'undefined' && window.location ? window.location.href : 'http://localhost/';
    const parsed = new URL(value, base);
    for (const [key] of parsed.searchParams) {
      if (/password|token|secret/i.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return parsed.href;
  } catch {
    return value;
  }
}

function currentUrl(): string {
  if (typeof window === 'undefined') {
    return '';
  }
  try {
    return filterUrl(window.location.href);
  } catch {
    return '';
  }
}

/**
 * 提取点击目标的低基数摘要：最多向上找 6 层，只读取 tag/id/class，且截断 class。
 * 不读取 input value 或文本内容，避免把用户输入带进监控数据。
 */
function elementDetails(target: EventTarget | null): Record<string, unknown> {
  let current: unknown = target;
  let depth = 0;
  while (current && depth < 6) {
    if (isRecord(current)) {
      const tagName = safeString(current.tagName);
      if (tagName) {
        const id = safeString(current.id);
        const className = safeString(current.className);
        return {
          target_tag: tagName.toLowerCase(),
          ...(id ? { target_id: id } : {}),
          ...(className ? { target_class: className.slice(0, 200) } : {}),
        };
      }
      current = current.parentElement;
    } else {
      break;
    }
    depth += 1;
  }
  return {};
}

function reportSafely(context: PluginContext, payload: Record<string, unknown>): void {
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

  private cleanup: (() => void) | null = null;

  /** 安装 click、History API、popstate 和 hashchange 监听器。 */
  public apply(context: PluginContext): void | (() => void) {
    if (this.cleanup) {
      return this.cleanup;
    }

    if (typeof window === 'undefined') {
      const noop = (): void => undefined;
      this.cleanup = noop;
      return noop;
    }

    const cleanups: Array<() => void> = [];
    const onClick: EventListener = (event) => {
      try {
        const click = event as MouseEvent;
        reportSafely(context, {
          action_type: 'click',
          route_url: currentUrl(),
          ...elementDetails(click.target),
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
      try {
        reportSafely(context, {
          action_type: 'navigation',
          navigation_type: 'pop_state',
          route_url: currentUrl(),
        });
      } catch {
        // 读取导航信息失败时跳过当前记录。
      }
    };
    const onHashChange: EventListener = () => {
      try {
        reportSafely(context, {
          action_type: 'navigation',
          navigation_type: 'hash_change',
          route_url: currentUrl(),
        });
      } catch {
        // 读取 hash 信息失败时跳过当前记录。
      }
    };
    try {
      cleanups.push(context.addListener(window, 'popstate', onPopState));
      cleanups.push(context.addListener(window, 'hashchange', onHashChange));
    } catch {
      // 部分宿主没有这两个事件；click 和 History 仍可独立工作。
    }

    const cleanup = (): void => {
      for (const remove of cleanups.splice(0)) {
        try {
          remove();
        } catch {
          // 继续清理其余监听器。
        }
      }
      this.cleanup = null;
    };
    this.cleanup = cleanup;
    return cleanup;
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
        try {
          reportSafely(context, {
            action_type: 'navigation',
            navigation_type: action,
            route_url: currentUrl(),
          });
        } catch {
          // 路由记录失败时保留 History API 的原有行为。
        }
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
