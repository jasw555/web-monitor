export interface ThrottledFunction<TArgs extends readonly unknown[]> {
  (...args: TArgs): void;
  cancel: () => void;
}

/**
 * 创建 leading + trailing throttle 函数。第一次调用立即执行，等待窗口内的最后一次
 * 参数会在窗口结束后补执行；`cancel` 会同时取消定时器和待执行参数。
 *
 * 用于限制高频 DOM/性能回调对队列的写入频率，同时提供 cancel 方便插件 cleanup。时间
 * 复杂度：每次调用 O(1)，内存复杂度 O(1)。
 */
export function throttle<TArgs extends readonly unknown[]>(
  callback: (...args: TArgs) => void,
  wait: number,
): ThrottledFunction<TArgs> {
  const delay = Math.max(0, wait);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastArgs: TArgs | undefined;
  let lastCallTime: number | undefined;

  const invoke = (): void => {
    if (!lastArgs) {
      return;
    }
    const args = lastArgs;
    lastArgs = undefined;
    lastCallTime = Date.now();
    callback(...args);
  };

  const throttled = ((...args: TArgs): void => {
    const now = Date.now();
    lastArgs = args;
    const remaining = delay - (now - (lastCallTime ?? 0));
    if (lastCallTime === undefined || remaining <= 0) {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      invoke();
      return;
    }
    if (timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        invoke();
      }, remaining);
    }
  }) as ThrottledFunction<TArgs>;

  throttled.cancel = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    lastArgs = undefined;
    lastCallTime = undefined;
  };

  return throttled;
}
