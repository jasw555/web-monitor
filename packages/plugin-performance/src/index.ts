/**
 * 采集 Web Vitals 和导航阶段耗时。
 *
 * 插件入口只保留与 core 兼容的最小类型，避免按需使用性能采集时引入额外运行时依赖。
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

type MetricName = 'fcp' | 'lcp' | 'cls' | 'fid';

/** 把浏览器 entry 映射为一个可上报的指标。 */
interface MetricSpec {
  readonly entryType: string;
  readonly metric: MetricName;
  readonly getValue: (entry: PerformanceEntry) => number | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeDuration(end: unknown, start: unknown): number | null {
  const endValue = finiteNumber(end);
  const startValue = finiteNumber(start);
  if (endValue === null || startValue === null) {
    return null;
  }

  return Math.max(0, endValue - startValue);
}

function reportMetric(
  context: PluginContext,
  metric: string,
  value: number,
  extra: Record<string, unknown> = {},
): void {
  try {
    context.report({
      event_type: 'performance',
      payload: {
        metric,
        value,
        ...extra,
      },
    });
  } catch {
    // 指标上报失败时跳过当前值，Observer 仍继续监听后续 entry。
  }
}

const METRIC_SPECS: readonly MetricSpec[] = [
  {
    entryType: 'paint',
    metric: 'fcp',
    getValue: (entry) => {
      if (entry.name !== 'first-contentful-paint') {
        return null;
      }
      return finiteNumber(entry.startTime);
    },
  },
  {
    entryType: 'largest-contentful-paint',
    metric: 'lcp',
    getValue: (entry) => finiteNumber(entry.startTime),
  },
  {
    entryType: 'layout-shift',
    metric: 'cls',
    getValue: (entry) => {
      if (!isRecord(entry) || entry.hadRecentInput === true) {
        return null;
      }
      return finiteNumber(entry.value);
    },
  },
  {
    entryType: 'first-input',
    metric: 'fid',
    getValue: (entry) => {
      if (!isRecord(entry)) {
        return null;
      }
      return nonNegativeDuration(entry.processingStart, entry.startTime);
    },
  },
];

/**
 * 采集 Web Vitals 与 Navigation Timing。
 *
 * 每类 PerformanceEntry 使用独立 Set 按 startTime 去重，覆盖 bfcache 恢复时浏览器
 * 重复返回 buffered entry 的情况。Observer 回调按本次 entry 数量线性处理，Set 查询
 * 平均为 O(1)。
 */
export class PerformancePlugin implements TrackerPlugin {
  public readonly name = 'performance';

  private cleanup: (() => void) | null = null;

  private readonly observers: PerformanceObserver[] = [];

  private readonly seenEntryStartTimes = new Map<string, Set<number>>();

  /** 采集当前页面已有的导航数据，并安装可用的 Web Vitals Observer。 */
  public apply(context: PluginContext): void | (() => void) {
    if (this.cleanup) {
      return this.cleanup;
    }

    const cleanups: Array<() => void> = [];
    const performanceObject = typeof performance === 'undefined' ? null : performance;

    if (performanceObject) {
      this.collectNavigationTiming(performanceObject, context);
      this.installObservers(context);
    }

    if (typeof window !== 'undefined') {
      try {
        const removePageShow = context.addListener(window, 'pageshow', () => {
          if (performanceObject) {
            this.collectNavigationTiming(performanceObject, context);
          }
        });
        cleanups.push(removePageShow);
      } catch {
        // 没有 pageshow 时无法补采 bfcache，首屏指标仍然可用。
      }
    }

    const cleanup = (): void => {
      for (const observer of this.observers.splice(0)) {
        try {
          observer.disconnect();
        } catch {
          // 某个 Observer 清理失败时继续处理剩余实例。
        }
      }
      for (const remove of cleanups.splice(0)) {
        try {
          remove();
        } catch {
          // 某个监听器清理失败时继续释放其他资源。
        }
      }
      this.seenEntryStartTimes.clear();
      this.cleanup = null;
    };

    this.cleanup = cleanup;
    return cleanup;
  }

  /** 为每种支持的 entry type 建立独立 Observer，避免一个指标失败影响其他指标。 */
  private installObservers(context: PluginContext): void {
    if (typeof PerformanceObserver === 'undefined') {
      return;
    }

    const supported = this.supportedEntryTypes();
    for (const spec of METRIC_SPECS) {
      if (supported && !supported.has(spec.entryType)) {
        continue;
      }

      let observer: PerformanceObserver | null = null;
      try {
        observer = new PerformanceObserver((list) => {
          try {
            for (const entry of list.getEntries()) {
              const value = spec.getValue(entry);
              const startTime = finiteNumber(entry.startTime);
              if (value === null || startTime === null || this.isSeen(spec.metric, startTime)) {
                continue;
              }

              this.markSeen(spec.metric, startTime);
              reportMetric(context, spec.metric, value, {
                start_time: startTime,
                duration: finiteNumber(entry.duration) ?? 0,
              });
            }
          } catch {
            // 单批 entry 结构异常时跳过该批，不影响其他指标的 Observer。
          }
        });
        try {
          // `type` 形式支持 buffered entry，旧版 Chrome/Safari 不支持时退回 entryTypes。
          observer.observe({ type: spec.entryType, buffered: true });
        } catch {
          try {
            observer.observe({ entryTypes: [spec.entryType] });
          } catch {
            // 两种 observe 形式都不支持时，及时断开这个未登记的 Observer。
            try {
              observer.disconnect();
            } catch {
              // 某些旧实现连 disconnect 也可能缺失。
            }
            continue;
          }
        }
        this.observers.push(observer);
      } catch {
        // 当前指标不可用，继续尝试安装其他指标。
      }
    }
  }

  private supportedEntryTypes(): Set<string> | null {
    try {
      const types = PerformanceObserver.supportedEntryTypes;
      return Array.isArray(types) ? new Set(types) : null;
    } catch {
      return null;
    }
  }

  private isSeen(metric: string, startTime: number): boolean {
    const entries = this.seenEntryStartTimes.get(metric);
    return entries?.has(startTime) ?? false;
  }

  private markSeen(metric: string, startTime: number): void {
    let entries = this.seenEntryStartTimes.get(metric);
    if (!entries) {
      entries = new Set<number>();
      this.seenEntryStartTimes.set(metric, entries);
    }
    entries.add(startTime);
  }

  /**
   * 读取导航计时，并将 DNS/TCP/SSL 转成毫秒字段；同一 startTime 只上报一次。
   * 遍历浏览器返回的 entry 列表为 O(n)，去重查询平均为 O(1)。
   */
  private collectNavigationTiming(performanceObject: Performance, context: PluginContext): void {
    let entries: PerformanceEntry[];
    try {
      entries = performanceObject.getEntriesByType('navigation');
    } catch {
      return;
    }
    if (!Array.isArray(entries)) {
      return;
    }

    for (const entry of entries) {
      try {
        const startTime = finiteNumber(entry.startTime);
        if (startTime === null || this.isSeen('navigation', startTime)) {
          continue;
        }

        if (!isRecord(entry)) {
          continue;
        }

        const dnsMs = nonNegativeDuration(entry.domainLookupEnd, entry.domainLookupStart);
        const tcpMs = nonNegativeDuration(entry.connectEnd, entry.connectStart);
        const secureStart = finiteNumber(entry.secureConnectionStart);
        const sslMs =
          secureStart !== null && secureStart !== 0
            ? nonNegativeDuration(entry.connectEnd, secureStart)
            : null;

        if (dnsMs === null && tcpMs === null && sslMs === null) {
          continue;
        }

        this.markSeen('navigation', startTime);
        reportMetric(context, 'navigation_timing', 0, {
          dns_ms: dnsMs ?? 0,
          tcp_ms: tcpMs ?? 0,
          ssl_ms: sslMs ?? 0,
          navigation_type: typeof entry.type === 'string' ? entry.type : 'unknown',
        });
      } catch {
        // 旧 WebView 可能缺少某个字段，跳过这条 navigation entry。
      }
    }
  }
}

export default PerformancePlugin;
