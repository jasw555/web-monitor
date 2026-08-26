import { filterUrl, generateUUID } from '@jasw/tracker-sdk-utils';
import { ContextManager } from './context';
import { detectEnv, getPageTitle, getPageUrl } from './environment';
import { err, ok, toTrackerError, type TrackerError } from './errors';
import { QueueManager } from './queue';
import { getStorage } from './storage';
import { sendBatch } from './transport';
import type {
  EnvironmentInfo,
  EventInput,
  FlushResult,
  JsonObject,
  PluginContext,
  ReportEvent,
  Result,
  TrackerConfig,
  TrackerPlugin,
} from './types';

const SDK_VERSION = '0.1.0';

/**
 * 面向 Web 应用的轻量级监控 Tracker。
 *
 * 采集、协议组装、队列和插件生命周期各自负责一层，核心实例不依赖具体插件，
 * 因此可以按子路径加载。同步调用返回 `Result`，网络刷新返回永不 reject 的 `FlushResult`。
 */
export class Tracker {
  private config: TrackerConfig | null = null;
  private environment: EnvironmentInfo = {};
  private contextManager: ContextManager | null = null;
  private queueManager: QueueManager | null = null;
  private readonly plugins: TrackerPlugin[] = [];
  private readonly cleanups: Array<() => void> = [];
  private tags: JsonObject = {};
  private extra: JsonObject = {};
  private initialized = false;
  private closed = false;
  private sampledIn = false;
  private closePromise: Promise<void> | null = null;

  /**
   * 初始化实例并安装已注册插件。
   *
   * 只能成功调用一次。初始化期间会读取环境信息、创建队列、确定本实例的采样结果，
   * 并注册页面可见性监听；采样未命中的实例不会安装插件监听器。
   */
  init(config: TrackerConfig): Result<void, TrackerError> {
    if (this.closed) {
      return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭，不能重新初始化'));
    }
    if (this.initialized) {
      return err(toTrackerError('ALREADY_INITIALIZED', 'Tracker 已经初始化'));
    }
    let validation: Result<void, TrackerError>;
    try {
      validation = validateConfig(config);
    } catch (cause: unknown) {
      return err(toTrackerError('INVALID_CONFIG', '配置读取失败', cause));
    }
    if (!validation.ok) {
      return validation;
    }

    try {
      // 保存配置快照，避免调用方后续修改原配置对象影响运行中的 Tracker。
      this.config = {
        appId: config.appId,
        reportUrl: config.reportUrl,
        sampleRate: config.sampleRate,
        ...(config.beforeReport !== undefined ? { beforeReport: config.beforeReport } : {}),
        ...(config.persistQueue !== undefined ? { persistQueue: config.persistQueue } : {}),
      };
      this.environment = detectEnv();
      this.contextManager = ContextManager.getInstance(this.config.appId);
      // 采样只在 init 时决定一次；之后每条事件复用该结果，避免同一页面前后口径不一致。
      this.sampledIn = Math.random() < this.config.sampleRate;
      this.queueManager = new QueueManager({
        appId: this.config.appId,
        persist: this.config.persistQueue === true,
        storage: getStorage('local'),
        sendBatch: (events, signal) =>
          sendBatch(
            { reportUrl: this.config?.reportUrl ?? '', appId: this.config?.appId ?? '' },
            events,
            signal,
          ),
      });
      this.initialized = true;
      this.closed = false;
      this.closePromise = null;
      this.installVisibilityListener();
    } catch (cause: unknown) {
      this.cleanup();
      this.queueManager?.dispose();
      this.config = null;
      this.contextManager = null;
      this.queueManager = null;
      this.initialized = false;
      return err(toTrackerError('INVALID_CONFIG', 'Tracker 初始化失败', cause));
    }

    if (this.sampledIn) {
      for (let index = 0; index < this.plugins.length; index += 1) {
        const plugin = this.plugins[index]!;
        const result = this.applyPlugin(plugin);
        if (!result.ok) {
          // 插件失败时回滚这次初始化，避免留下半套监听器。
          this.plugins.splice(index, 1);
          this.cleanup();
          this.queueManager?.dispose();
          this.initialized = false;
          this.queueManager = null;
          return result;
        }
      }
    }
    return ok(undefined);
  }

  /**
   * 注册一个插件。
   *
   * 初始化前注册的插件会在 `init` 中按注册顺序应用；初始化后注册的插件会立即应用。
   * `name` 必须唯一，插件初始化失败时会回滚本次注册产生的监听器。
   */
  use(plugin: TrackerPlugin): Result<void, TrackerError> {
    if (this.closed) {
      return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭'));
    }
    let pluginName: string;
    let apply: unknown;
    try {
      pluginName = plugin?.name;
      apply = plugin?.apply;
    } catch (cause: unknown) {
      return err(toTrackerError('PLUGIN_ERROR', '插件名称读取失败', cause));
    }
    if (
      !plugin ||
      typeof apply !== 'function' ||
      typeof pluginName !== 'string' ||
      pluginName.length === 0
    ) {
      return err(toTrackerError('PLUGIN_ERROR', '插件必须包含 name 和 apply 方法'));
    }
    try {
      if (this.plugins.some((item) => item.name === pluginName)) {
        return err(toTrackerError('DUPLICATE_PLUGIN', `插件 ${pluginName} 已注册`));
      }
    } catch (cause: unknown) {
      return err(toTrackerError('PLUGIN_ERROR', '插件名称读取失败', cause));
    }
    this.plugins.push(plugin);
    if (this.initialized && this.sampledIn) {
      const result = this.applyPlugin(plugin);
      if (!result.ok) {
        this.plugins.pop();
        return result;
      }
    }
    return ok(undefined);
  }

  /** 设置所有后续事件都会带上的公共标签；同名键由本次调用覆盖。 */
  setTags(tags: JsonObject): Result<void, TrackerError> {
    if (this.closed) return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭'));
    if (!isObjectRecord(tags)) return err(toTrackerError('INVALID_EVENT', 'tags 必须是对象'));
    try {
      this.tags = { ...this.tags, ...tags };
    } catch (cause: unknown) {
      return err(toTrackerError('INVALID_EVENT', 'tags 合并失败', cause));
    }
    return ok(undefined);
  }

  /** 设置所有后续事件都会带上的公共扩展字段；同名键由本次调用覆盖。 */
  setExtra(extra: JsonObject): Result<void, TrackerError> {
    if (this.closed) return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭'));
    if (!isObjectRecord(extra)) return err(toTrackerError('INVALID_EVENT', 'extra 必须是对象'));
    try {
      this.extra = { ...this.extra, ...extra };
    } catch (cause: unknown) {
      return err(toTrackerError('INVALID_EVENT', 'extra 合并失败', cause));
    }
    return ok(undefined);
  }

  /**
   * 组装并加入一个事件。
   *
   * 该方法只表示事件已进入内存队列，并不代表服务器已经收到数据；事件会在空闲时
   * 批量发送。未初始化、采样未命中或队列已满时分别返回对应的 `Result`。
   */
  report(input: EventInput): Result<void, TrackerError> {
    if (this.closed) return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭'));
    if (!this.initialized || !this.config || !this.contextManager || !this.queueManager) {
      return err(toTrackerError('NOT_INITIALIZED', 'Tracker 尚未初始化'));
    }
    let eventType: string | undefined;
    try {
      eventType = input?.event_type;
    } catch (cause: unknown) {
      return err(toTrackerError('INVALID_EVENT', 'event_type 读取失败', cause));
    }
    if (typeof eventType !== 'string' || eventType.length === 0) {
      return err(toTrackerError('INVALID_EVENT', 'event_type 不能为空'));
    }
    let inputTags: JsonObject | undefined;
    let inputExtra: JsonObject | undefined;
    let inputPayload: JsonObject | undefined;
    try {
      inputTags = input?.tags;
      inputExtra = input?.extra;
      inputPayload = input?.payload;
    } catch (cause: unknown) {
      return err(toTrackerError('INVALID_EVENT', '事件字段读取失败', cause));
    }
    if (inputTags !== undefined && !isObjectRecord(inputTags)) {
      return err(toTrackerError('INVALID_EVENT', 'tags 必须是对象'));
    }
    if (inputExtra !== undefined && !isObjectRecord(inputExtra)) {
      return err(toTrackerError('INVALID_EVENT', 'extra 必须是对象'));
    }
    if (inputPayload !== undefined && !isObjectRecord(inputPayload)) {
      return err(toTrackerError('INVALID_EVENT', 'payload 必须是对象'));
    }
    if (!this.sampledIn) return ok(undefined);

    let event: ReportEvent;
    try {
      const context = this.contextManager.getContext();
      const eventBase: ReportEvent = {
        event_id: generateUUID(),
        app_id: this.config.appId,
        event_type: eventType,
        timestamp: Date.now(),
        device_id: context.device_id,
        session_id: context.session_id,
        page_url: filterUrl(getPageUrl()),
        ...this.environment,
        sdk_version: SDK_VERSION,
        tags: { ...this.tags, ...(inputTags ?? {}) },
        extra: { ...this.extra, ...(inputExtra ?? {}) },
        payload: { ...(inputPayload ?? {}) },
      };
      const pageTitle = getPageTitle();
      event = pageTitle ? { ...eventBase, page_title: pageTitle } : eventBase;
    } catch (cause: unknown) {
      return err(toTrackerError('INVALID_EVENT', '事件组装失败', cause));
    }

    const transformed = this.applyBeforeReport(event);
    if (!transformed.ok) return transformed;
    if (transformed.value === null) return ok(undefined);
    let queued: Result<void, TrackerError>;
    try {
      queued = this.queueManager.add(transformed.value);
    } catch (cause: unknown) {
      return err(toTrackerError('PERSISTENCE_ERROR', '事件入队失败', cause));
    }
    if (queued.ok) this.contextManager.touch();
    return queued;
  }

  /**
   * 立即刷新当前队列，并等待本轮发送结果。
   *
   * 默认超时为 5000ms；可以通过 `AbortSignal` 主动取消。无论超时、取消还是网络失败，
   * Promise 都会 resolve 为 `FlushResult`，不会向业务代码抛出未处理 rejection；并发调用
   * 会复用同一个 Promise。
   */
  flush(timeout = 5000, signal?: AbortSignal): Promise<FlushResult> {
    if (!this.queueManager) {
      return Promise.resolve({
        success: false,
        sent: 0,
        error: toTrackerError(
          this.closed ? 'SDK_CLOSED' : 'NOT_INITIALIZED',
          this.closed ? 'Tracker 已关闭' : 'Tracker 尚未初始化',
        ),
      });
    }
    try {
      return this.queueManager.flush(timeout, signal);
    } catch (cause: unknown) {
      return Promise.resolve({
        success: false,
        sent: 0,
        error: toTrackerError('NETWORK_ERROR', '队列刷新失败', cause),
      });
    }
  }

  /**
   * 丢弃尚未发送的内存事件并取消当前请求。
   *
   * `persist=false` 同时删除离线缓存；`persist=true` 只清空本次实例的内存队列，
   * 让持久化缓存留给后续实例恢复。
   */
  clear(persist = false): void {
    try {
      this.queueManager?.clear(persist);
    } catch {
      // 清理是释放流程，Abort 或 Timer 的异常不应阻断页面退出。
    }
  }

  /**
   * 关闭实例：禁止新事件、尝试完成最后一次刷新，然后移除所有插件监听器。
   * 多次调用会复用第一次关闭操作的 Promise。
   */
  close(timeout = 5000): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async (): Promise<void> => {
      try {
        await this.flush(timeout);
      } finally {
        this.cleanup();
        try {
          this.queueManager?.dispose();
        } catch {
          // 清理某一项失败时，仍把 Tracker 标记为已释放。
        }
        this.initialized = false;
        this.queueManager = null;
      }
    })().catch(() => undefined);
    return this.closePromise;
  }

  /** 同步清理实例的兼容别名；不会等待最后一次网络刷新。 */
  destroy(): void {
    this.closed = true;
    this.cleanup();
    try {
      this.queueManager?.dispose();
    } catch {
      // 释放监听器和队列；重复调用保持无害。
    }
    this.initialized = false;
    this.queueManager = null;
  }

  private applyBeforeReport(event: ReportEvent): Result<ReportEvent | null, TrackerError> {
    const callback = this.config?.beforeReport;
    if (!callback) return ok(event);
    const protectedFields = {
      event_id: event.event_id,
      app_id: event.app_id,
      timestamp: event.timestamp,
      device_id: event.device_id,
      session_id: event.session_id,
      sdk_version: event.sdk_version,
    };
    try {
      const result = callback(event);
      if (result === null) return ok(null);
      if (result !== undefined && !isObjectRecord(result)) {
        return err(toTrackerError('PLUGIN_ERROR', 'beforeReport 必须返回事件对象或 null'));
      }
      const candidate = result === undefined ? { ...event } : { ...result };
      if (!isReportEvent(candidate)) {
        return err(toTrackerError('PLUGIN_ERROR', 'beforeReport 返回的事件结构无效'));
      }
      if (
        candidate.event_id !== protectedFields.event_id ||
        candidate.app_id !== protectedFields.app_id ||
        candidate.timestamp !== protectedFields.timestamp ||
        candidate.device_id !== protectedFields.device_id ||
        candidate.session_id !== protectedFields.session_id ||
        candidate.sdk_version !== protectedFields.sdk_version
      ) {
        return err(toTrackerError('PLUGIN_ERROR', 'beforeReport 不得覆盖保留信封字段'));
      }
      // 回调可能修改 page_url，因此在回调之后再做一次脱敏。
      return ok({ ...candidate, page_url: filterUrl(candidate.page_url) });
    } catch (cause: unknown) {
      return err(toTrackerError('PLUGIN_ERROR', 'beforeReport 执行失败', cause));
    }
  }

  private applyPlugin(plugin: TrackerPlugin): Result<void, TrackerError> {
    const cleanupStart = this.cleanups.length;
    try {
      const cleanup = plugin.apply(this.createPluginContext());
      if (typeof cleanup === 'function') this.registerCleanup(cleanup);
      return ok(undefined);
    } catch (cause: unknown) {
      this.rollbackCleanups(cleanupStart);
      return err(
        toTrackerError('PLUGIN_ERROR', `插件 ${pluginNameSafe(plugin)} 初始化失败`, cause),
      );
    }
  }

  private createPluginContext(): PluginContext {
    return {
      report: (input) => this.report(input),
      addListener: (target, type, listener, options) => {
        target.addEventListener(type, listener, options);
        const cleanup = (): void => target.removeEventListener(type, listener, options);
        this.registerCleanup(cleanup);
        return cleanup;
      },
    };
  }

  private installVisibilityListener(): void {
    if (typeof document === 'undefined') return;
    const listener = (): void => {
      try {
        if (document.visibilityState === 'hidden') void this.flush(3000);
      } catch {
        // 读不到页面状态时跳过自动刷新，手动 flush 仍可用。
      }
    };
    try {
      document.addEventListener('visibilitychange', listener);
      this.registerCleanup(() => document.removeEventListener('visibilitychange', listener));
    } catch {
      // 没有 visibilitychange 时仍保留手动 flush。
    }
  }

  private cleanup(): void {
    while (this.cleanups.length > 0) {
      const cleanup = this.cleanups.pop();
      try {
        cleanup?.();
      } catch {
        // 一个插件清理失败，不影响其余插件。
      }
    }
  }

  /** 注册唯一 cleanup，避免插件同时返回 addListener 的清理函数时重复执行。 */
  private registerCleanup(cleanup: () => void): void {
    if (!this.cleanups.includes(cleanup)) {
      this.cleanups.push(cleanup);
    }
  }

  /** 回滚一次插件 apply 期间新增的监听器，避免部分初始化留下悬挂副作用。 */
  private rollbackCleanups(start: number): void {
    while (this.cleanups.length > start) {
      const cleanup = this.cleanups.pop();
      try {
        cleanup?.();
      } catch {
        // 回滚时继续释放剩余监听器。
      }
    }
  }
}

/** 创建一个尚未初始化的 Tracker，适合在应用入口集中配置。 */
export function createTracker(): Tracker {
  return new Tracker();
}

function validateConfig(config: TrackerConfig): Result<void, TrackerError> {
  if (!config || typeof config.appId !== 'string' || config.appId.trim().length === 0) {
    return err(toTrackerError('INVALID_CONFIG', 'appId 不能为空'));
  }
  if (typeof config.reportUrl !== 'string' || config.reportUrl.trim().length === 0) {
    return err(toTrackerError('INVALID_CONFIG', 'reportUrl 不能为空'));
  }
  if (!Number.isFinite(config.sampleRate) || config.sampleRate < 0 || config.sampleRate > 1) {
    return err(toTrackerError('INVALID_CONFIG', 'sampleRate 必须位于 0 到 1 之间'));
  }
  if (config.beforeReport !== undefined && typeof config.beforeReport !== 'function') {
    return err(toTrackerError('INVALID_CONFIG', 'beforeReport 必须是函数'));
  }
  if (config.persistQueue !== undefined && typeof config.persistQueue !== 'boolean') {
    return err(toTrackerError('INVALID_CONFIG', 'persistQueue 必须是布尔值'));
  }
  return ok(undefined);
}

function pluginNameSafe(plugin: TrackerPlugin): string {
  try {
    return typeof plugin.name === 'string' ? plugin.name : 'unknown';
  } catch {
    return 'unknown';
  }
}

function isObjectRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReportEvent(value: unknown): value is ReportEvent {
  if (!isObjectRecord(value)) return false;
  return (
    typeof value.event_id === 'string' &&
    value.event_id.length > 0 &&
    typeof value.app_id === 'string' &&
    value.app_id.length > 0 &&
    typeof value.event_type === 'string' &&
    value.event_type.length > 0 &&
    typeof value.timestamp === 'number' &&
    Number.isFinite(value.timestamp) &&
    typeof value.device_id === 'string' &&
    typeof value.session_id === 'string' &&
    typeof value.page_url === 'string' &&
    typeof value.sdk_version === 'string' &&
    isObjectRecord(value.tags) &&
    isObjectRecord(value.extra) &&
    isObjectRecord(value.payload)
  );
}
