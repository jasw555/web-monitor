export type HistoryNavigationType = 'push_state' | 'replace_state';
type HistoryMethodName = 'pushState' | 'replaceState';
type HistoryMethod = (
  this: History,
  data: unknown,
  unused: string,
  url?: string | URL | null,
) => void;
const HISTORY_NEXT = Symbol.for('jasw.tracker.history.next');

interface HistoryWrapper extends HistoryMethod {
  [HISTORY_NEXT]?: HistoryMethod;
}

function isHistoryWrapper(value: unknown): value is HistoryWrapper {
  return typeof value === 'function';
}

/**
 * 只复用 History 包装协议；每次调用的回调和生命周期仍然独立。
 * cleanup 在共享链上移除自己的节点，不能识别的外部包装器则通过 active 标记静默。
 */
export function observeHistory(onChange: (type: HistoryNavigationType) => void): () => void {
  if (typeof history === 'undefined') return (): void => undefined;
  const target = history;
  const originals: Partial<Record<HistoryMethodName, HistoryMethod>> = {};
  const wrappers: Partial<Record<HistoryMethodName, HistoryWrapper>> = {};
  let active = true;

  for (const methodName of ['pushState', 'replaceState'] as const) {
    let original: HistoryMethod;
    try {
      original = target[methodName];
    } catch {
      continue;
    }
    if (typeof original !== 'function') continue;
    originals[methodName] = original;
    const navigationType = methodName === 'pushState' ? 'push_state' : 'replace_state';
    const wrapped: HistoryWrapper = function (
      this: History,
      ...args: Parameters<HistoryMethod>
    ): void {
      const next = wrapped[HISTORY_NEXT] ?? original;
      next.apply(this, args);
      if (active) {
        try {
          onChange(navigationType);
        } catch {
          // 监听回调不得改变原生 History 的行为。
        }
      }
    };
    wrapped[HISTORY_NEXT] = original;
    try {
      target[methodName] = wrapped;
      wrappers[methodName] = wrapped;
    } catch {
      // 只读方法只跳过本项，不影响另一种 History 操作。
    }
  }

  return (): void => {
    active = false;
    for (const methodName of ['pushState', 'replaceState'] as const) {
      const original = originals[methodName];
      const wrapped = wrappers[methodName];
      if (!original || !wrapped) continue;
      try {
        const current = target[methodName];
        if (current === wrapped) {
          target[methodName] = wrapped[HISTORY_NEXT] ?? original;
          continue;
        }
        let node: unknown = current;
        const visited = new Set<HistoryMethod>();
        while (isHistoryWrapper(node) && !visited.has(node)) {
          visited.add(node);
          const next = node[HISTORY_NEXT];
          if (next === wrapped) {
            node[HISTORY_NEXT] = wrapped[HISTORY_NEXT] ?? original;
            break;
          }
          node = next;
        }
      } catch {
        // 继续清理另一个方法；清理失败时保留外部包装链，本包装器由 active 标记失效。
      }
    }
  };
}
