import { filterUrl, observeHistory } from '@jasw/tracker-sdk-utils';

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

/** 复制 core 的最小插件契约，使子路径类型声明保持独立。 */
export interface TrackerPlugin {
  readonly name: string;
  apply(context: PluginContext): void | (() => void);
}

const SAFE_MONITOR_ID = /^[A-Za-z][A-Za-z0-9:_-]{0,63}$/;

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

function elementDetails(target: EventTarget | null): JsonObject {
  let current: unknown = target;
  let depth = 0;
  let details: JsonObject | null = null;
  while (current && depth < 6) {
    if (isRecord(current)) {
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

/** 忽略范围不受摘要遍历深度限制，并检查 Shadow DOM 的真实事件路径。 */
function isIgnored(event: Event): boolean {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
  if (path.some((node) => isRecord(node) && hasAttribute(node, 'data-monitor-ignore'))) {
    return true;
  }
  let current: unknown = event.target;
  const visited = new Set<unknown>();
  while (isRecord(current) && !visited.has(current)) {
    visited.add(current);
    if (hasAttribute(current, 'data-monitor-ignore')) return true;
    current = current.parentElement;
  }
  return false;
}

function reportSafely(context: PluginContext, payload: JsonObject): void {
  try {
    context.report({ event_type: 'action', payload });
  } catch {
    // 上报失败时忽略当前动作事件，不影响已完成的点击。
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
        if (!active || isIgnored(event)) return;
        const click = event as MouseEvent;
        const details = elementDetails(click.target);
        reportSafely(context, {
          action_type: 'click',
          route_url: currentUrl(),
          ...details,
        });
      } catch {
        // 目标节点结构不完整时忽略当前点击。
      }
    };

    try {
      cleanups.push(context.addListener(window, 'click', onClick, true));
    } catch {
      // 没有 click 事件能力时，仍尝试保留 History 采集。
    }

    cleanups.push(
      observeHistory((navigationType) => {
        reportSafely(context, {
          action_type: 'navigation',
          navigation_type: navigationType,
          route_url: currentUrl(),
        });
      }),
    );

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
}

export default ActionPlugin;
