/** 采集标准 Web Vitals 与 Navigation Timing。 */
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

interface FinalMetricCandidate {
  readonly value: number;
  readonly startTime: number;
  readonly duration: number;
}

interface VitalState {
  readonly observers: PerformanceObserver[];
  readonly drains: Array<() => void>;
  readonly seen: Map<string, Set<number>>;
  latestLcp: FinalMetricCandidate | null;
  lcpFinalized: boolean;
  clsSupported: boolean;
  clsLastReportedValue: number | null;
  clsSawEntry: boolean;
  clsSessionValue: number;
  clsSessionFirstTime: number;
  clsSessionLastTime: number;
  clsMaxValue: number;
  clsMaxStartTime: number;
  navigationType: 'navigate' | 'bfcache_restore';
}

const MAX_SEEN_PER_METRIC = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeDuration(end: unknown, start: unknown): number | null {
  const endValue = finiteNumber(end);
  const startValue = finiteNumber(start);
  return endValue === null || startValue === null ? null : Math.max(0, endValue - startValue);
}

function reportMetric(
  context: PluginContext,
  metric: string,
  value: number,
  extra: JsonObject = {},
): void {
  try {
    context.report({
      event_type: 'performance',
      payload: { metric, value, ...extra },
    });
  } catch {
    // 性能采集不得影响页面主流程或其余 Observer。
  }
}

function isSeen(state: VitalState, metric: string, startTime: number): boolean {
  return state.seen.get(metric)?.has(startTime) ?? false;
}

/**
 * 记录 entry.startTime，并限制每类指标最多保留 512 个值。
 * Set 查询平均 O(1)，达到上限后删除最早插入项也是 O(1)。
 */
function markSeen(state: VitalState, metric: string, startTime: number): void {
  let entries = state.seen.get(metric);
  if (!entries) {
    entries = new Set<number>();
    state.seen.set(metric, entries);
  }
  if (entries.has(startTime)) return;
  if (entries.size >= MAX_SEEN_PER_METRIC) {
    const oldest = entries.values().next().value as number | undefined;
    if (oldest !== undefined) entries.delete(oldest);
  }
  entries.add(startTime);
}

function resetVitalsForBfcache(state: VitalState): void {
  state.latestLcp = null;
  state.lcpFinalized = false;
  state.clsLastReportedValue = null;
  state.clsSawEntry = false;
  state.clsSessionValue = 0;
  state.clsSessionFirstTime = 0;
  state.clsSessionLastTime = 0;
  state.clsMaxValue = 0;
  state.clsMaxStartTime = 0;
  state.navigationType = 'bfcache_restore';
}

function finalizeLcp(state: VitalState, context: PluginContext): void {
  if (state.lcpFinalized) return;
  state.lcpFinalized = true;
  const candidate = state.latestLcp;
  if (!candidate) return;
  reportMetric(context, 'lcp', candidate.value, {
    start_time: candidate.startTime,
    duration: candidate.duration,
    is_final: true,
    navigation_type: state.navigationType,
  });
}

function finalizeCls(state: VitalState, context: PluginContext): void {
  if (!state.clsSupported || state.clsLastReportedValue === state.clsMaxValue) return;
  state.clsLastReportedValue = state.clsMaxValue;
  reportMetric(context, 'cls', state.clsMaxValue, {
    start_time: state.clsMaxStartTime,
    is_final: true,
    navigation_type: state.navigationType,
  });
}

function finalizeVitals(state: VitalState, context: PluginContext): void {
  drainObservers(state);
  finalizeLcp(state, context);
  finalizeCls(state, context);
}

function drainObservers(state: VitalState): void {
  for (const drain of state.drains) drain();
}

/**
 * 按 Web Vitals 定义维护 CLS 最大 session window：窗口最多 5 秒，且相邻布局
 * 偏移小于 1 秒。边界必须使用严格小于，否则恰好 1 秒或 5 秒的 entry 会被错误
 * 合并进上一个窗口。单条 entry 处理为 O(1)。
 */
function consumeClsEntry(state: VitalState, entry: PerformanceEntry): void {
  if (!isRecord(entry) || entry.hadRecentInput === true) return;
  const value = finiteNumber(entry.value);
  const startTime = finiteNumber(entry.startTime);
  if (value === null || startTime === null || isSeen(state, 'cls', startTime)) return;
  markSeen(state, 'cls', startTime);

  const continuesWindow =
    state.clsSawEntry &&
    startTime - state.clsSessionLastTime < 1_000 &&
    startTime - state.clsSessionFirstTime < 5_000;
  if (continuesWindow) {
    state.clsSessionValue += value;
    state.clsSessionLastTime = startTime;
  } else {
    state.clsSawEntry = true;
    state.clsSessionValue = value;
    state.clsSessionFirstTime = startTime;
    state.clsSessionLastTime = startTime;
  }

  if (state.clsSessionValue > state.clsMaxValue) {
    state.clsMaxValue = state.clsSessionValue;
    state.clsMaxStartTime = state.clsSessionFirstTime;
  }
}

function consumeLcpEntry(state: VitalState, entry: PerformanceEntry): void {
  const startTime = finiteNumber(entry.startTime);
  if (startTime === null || isSeen(state, 'lcp', startTime) || state.lcpFinalized) return;
  markSeen(state, 'lcp', startTime);
  if (!state.latestLcp || startTime >= state.latestLcp.startTime) {
    state.latestLcp = {
      value: startTime,
      startTime,
      duration: finiteNumber(entry.duration) ?? 0,
    };
  }
}

function consumeImmediateMetric(
  state: VitalState,
  context: PluginContext,
  metric: 'fcp' | 'fid',
  entry: PerformanceEntry,
): void {
  const startTime = finiteNumber(entry.startTime);
  if (startTime === null || isSeen(state, metric, startTime)) return;
  let value: number | null = null;
  if (metric === 'fcp') {
    if (entry.name !== 'first-contentful-paint') return;
    value = startTime;
  } else if (isRecord(entry)) {
    value = nonNegativeDuration(entry.processingStart, entry.startTime);
  }
  if (value === null) return;
  markSeen(state, metric, startTime);
  reportMetric(context, metric, value, {
    start_time: startTime,
    duration: finiteNumber(entry.duration) ?? 0,
  });
}

function supportedEntryTypes(): Set<string> | null {
  try {
    const types = PerformanceObserver.supportedEntryTypes;
    return Array.isArray(types) ? new Set(types) : null;
  } catch {
    return null;
  }
}

function installObserver(
  state: VitalState,
  entryType: string,
  callback: (entry: PerformanceEntry) => void,
): boolean {
  let observer: PerformanceObserver;
  try {
    observer = new PerformanceObserver((list) => {
      try {
        for (const entry of list.getEntries()) callback(entry);
      } catch {
        // 非标准 entry 只丢弃当前批次。
      }
    });
  } catch {
    return false;
  }

  try {
    observer.observe({ type: entryType, buffered: true });
  } catch {
    try {
      observer.observe({ entryTypes: [entryType] });
    } catch {
      try {
        observer.disconnect();
      } catch {
        // 兼容缺少完整 Observer 实现的旧 WebView。
      }
      return false;
    }
  }
  state.observers.push(observer);
  state.drains.push(() => {
    try {
      for (const entry of observer.takeRecords()) callback(entry);
    } catch {
      // 某些旧实现不支持 takeRecords，等待正常回调即可。
    }
  });
  return true;
}

function installObservers(state: VitalState, context: PluginContext): void {
  if (typeof PerformanceObserver === 'undefined') return;
  const supported = supportedEntryTypes();
  const supports = (type: string): boolean => !supported || supported.has(type);

  if (supports('paint')) {
    installObserver(state, 'paint', (entry) =>
      consumeImmediateMetric(state, context, 'fcp', entry),
    );
  }
  if (supports('largest-contentful-paint')) {
    installObserver(state, 'largest-contentful-paint', (entry) => consumeLcpEntry(state, entry));
  }
  if (supports('layout-shift')) {
    state.clsSupported = installObserver(state, 'layout-shift', (entry) =>
      consumeClsEntry(state, entry),
    );
  }
  if (supports('first-input')) {
    installObserver(state, 'first-input', (entry) =>
      consumeImmediateMetric(state, context, 'fid', entry),
    );
  }
}

/** 采集 Web Vitals 与 Navigation Timing；每次 apply 都拥有独立采集状态。 */
export class PerformancePlugin implements TrackerPlugin {
  public readonly name = 'performance';

  public apply(context: PluginContext): void | (() => void) {
    const state: VitalState = {
      observers: [],
      drains: [],
      seen: new Map(),
      latestLcp: null,
      lcpFinalized: false,
      clsSupported: false,
      clsLastReportedValue: null,
      clsSawEntry: false,
      clsSessionValue: 0,
      clsSessionFirstTime: 0,
      clsSessionLastTime: 0,
      clsMaxValue: 0,
      clsMaxStartTime: 0,
      navigationType: 'navigate',
    };
    const cleanups: Array<() => void> = [];
    const performanceObject = typeof performance === 'undefined' ? null : performance;

    if (performanceObject) {
      this.collectNavigationTiming(performanceObject, context, state);
      installObservers(state, context);
    }

    if (typeof window !== 'undefined') {
      const onPageShow: EventListener = (event) => {
        if (isRecord(event) && event.persisted === true) resetVitalsForBfcache(state);
        if (performanceObject) this.collectNavigationTiming(performanceObject, context, state);
      };
      const onPageHide: EventListener = () => finalizeVitals(state, context);
      const onVisibilityChange: EventListener = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
          finalizeVitals(state, context);
        }
      };
      const onFirstInteraction: EventListener = (event) => {
        // 脚本派发的合成事件不代表真实用户交互，不能提前冻结 LCP。
        try {
          if (event.isTrusted !== true) return;
        } catch {
          return;
        }
        drainObservers(state);
        finalizeLcp(state, context);
      };

      for (const [target, type, listener, options] of [
        [window, 'pageshow', onPageShow, undefined],
        [window, 'pagehide', onPageHide, undefined],
        [document, 'visibilitychange', onVisibilityChange, undefined],
        [window, 'keydown', onFirstInteraction, true],
        [window, 'click', onFirstInteraction, true],
      ] as const) {
        try {
          cleanups.push(context.addListener(target, type, listener, options));
        } catch {
          // 生命周期能力缺失时仍保留可用的即时指标。
        }
      }
    }

    let cleaned = false;
    return (): void => {
      if (cleaned) return;
      cleaned = true;
      // Tracker.close 会先执行插件 cleanup，再进行最后一次 flush；此处先 drain
      // Observer 并提交最终 LCP/CLS，避免可见页主动关闭实例时丢失指标。
      finalizeVitals(state, context);
      for (const observer of state.observers.splice(0)) {
        try {
          observer.disconnect();
        } catch {
          // 继续释放其余资源。
        }
      }
      for (const remove of cleanups.splice(0)) {
        try {
          remove();
        } catch {
          // 继续释放其余监听器。
        }
      }
      state.seen.clear();
      state.drains.splice(0);
    };
  }

  /**
   * 读取 DNS/TCP/SSL 耗时，同一 startTime 只上报一次。遍历复杂度 O(n)，
   * 去重查询平均 O(1)。
   */
  private collectNavigationTiming(
    performanceObject: Performance,
    context: PluginContext,
    state: VitalState,
  ): void {
    let entries: PerformanceEntry[];
    try {
      entries = performanceObject.getEntriesByType('navigation');
    } catch {
      return;
    }
    if (!Array.isArray(entries)) return;

    for (const entry of entries) {
      try {
        const startTime = finiteNumber(entry.startTime);
        if (startTime === null || isSeen(state, 'navigation', startTime) || !isRecord(entry)) {
          continue;
        }
        const dnsMs = nonNegativeDuration(entry.domainLookupEnd, entry.domainLookupStart);
        const secureStart = finiteNumber(entry.secureConnectionStart);
        // HTTPS 将 connectStart→secureConnectionStart 计为 TCP，后半段单独计为 TLS，
        // 避免 tcp_ms 与 ssl_ms 重叠；HTTP/缓存连接仍回退到 connectEnd。
        const tcpMs = nonNegativeDuration(
          secureStart !== null && secureStart > 0 ? secureStart : entry.connectEnd,
          entry.connectStart,
        );
        const sslMs =
          secureStart !== null && secureStart !== 0
            ? nonNegativeDuration(entry.connectEnd, secureStart)
            : null;
        if (dnsMs === null && tcpMs === null && sslMs === null) continue;

        markSeen(state, 'navigation', startTime);
        reportMetric(context, 'navigation_timing', 0, {
          dns_ms: dnsMs ?? 0,
          tcp_ms: tcpMs ?? 0,
          ssl_ms: sslMs ?? 0,
          navigation_type: typeof entry.type === 'string' ? entry.type : 'unknown',
        });
      } catch {
        // 旧浏览器缺少字段时跳过当前 entry。
      }
    }
  }
}

export default PerformancePlugin;
