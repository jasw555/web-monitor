import { filterUrl, generateUUID } from '@jasw/tracker-sdk-utils';
import { ContextManager } from './context';
import { detectEnv, getPageTitle, getPageUrl } from './environment';
import { err, ok, toTrackerError, type TrackerError } from './errors';
import { snapshotJsonObject, snapshotReportEvent } from './json';
import { QueueManager, type QueueCheckpoint } from './queue';
import { getStorage } from './storage';
import { sendBatch } from './transport';
import type {
  CloseOptions,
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

declare const __JASW_SDK_VERSION__: string;
const SDK_VERSION = typeof __JASW_SDK_VERSION__ === 'string' ? __JASW_SDK_VERSION__ : '0.0.0-dev';

interface PluginScope {
  active: boolean;
  committed: boolean;
  finalizing: boolean;
  readonly cleanups: Array<() => void>;
}

interface PluginTransaction {
  readonly checkpoint: QueueCheckpoint;
  readonly cleanupStart: number;
  readonly scopes: PluginScope[];
}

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
  private initializing = false;
  private applyingPlugins = false;
  private pluginTransaction: PluginTransaction | null = null;
  private closed = false;
  private sampledIn = false;
  private closePromise: Promise<void> | null = null;
  private discardOnClose = false;
  private finishClosing: (() => void) | undefined;

  /**
   * 初始化实例并安装已注册插件。
   *
   * 只能成功调用一次。初始化期间会读取环境信息、创建队列、确定本实例的采样结果，
   * 并注册页面可见性监听；采样未命中的实例不会安装插件监听器。
   */
  init(config: TrackerConfig): Result<void, TrackerError> {
    if (this.closed || this.closePromise) {
      return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭，不能重新初始化'));
    }
    if (this.initialized || this.initializing) {
      return err(toTrackerError('ALREADY_INITIALIZED', 'Tracker 已经初始化'));
    }
    this.initializing = true;
    let configSnapshot: Result<TrackerConfig, TrackerError>;
    try {
      configSnapshot = snapshotConfig(config);
    } catch (cause: unknown) {
      this.initializing = false;
      return err(toTrackerError('INVALID_CONFIG', '配置读取失败', cause));
    }
    if (!configSnapshot.ok) {
      this.initializing = false;
      return configSnapshot;
    }
    let validation: Result<void, TrackerError>;
    try {
      validation = validateConfig(configSnapshot.value);
    } catch (cause: unknown) {
      this.initializing = false;
      return err(toTrackerError('INVALID_CONFIG', '配置读取失败', cause));
    }
    if (!validation.ok) {
      this.initializing = false;
      return validation;
    }
    if (this.closed || this.closePromise) {
      this.initializing = false;
      return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭，不能重新初始化'));
    }

    try {
      // 保存配置快照，避免调用方后续修改原配置对象影响运行中的 Tracker。
      this.config = {
        appId: configSnapshot.value.appId.trim(),
        reportUrl: configSnapshot.value.reportUrl.trim(),
        sampleRate: configSnapshot.value.sampleRate,
        ...(configSnapshot.value.beforeReport !== undefined
          ? { beforeReport: configSnapshot.value.beforeReport }
          : {}),
        ...(configSnapshot.value.persistQueue !== undefined
          ? { persistQueue: configSnapshot.value.persistQueue }
          : {}),
      };
      this.environment = detectEnv();
      this.contextManager = ContextManager.getInstance(this.config.appId);
      const queueOwnerId = this.contextManager.getContext().session_id;
      // 采样只在 init 时决定一次；之后每条事件复用该结果，避免同一页面前后口径不一致。
      this.sampledIn = Math.random() < this.config.sampleRate;
      this.queueManager = new QueueManager({
        appId: this.config.appId,
        persist: this.config.persistQueue === true,
        storage: getStorage('local'),
        ownerId: queueOwnerId,
        sendBatch: (events, signal, preferBeacon) =>
          sendBatch(
            {
              reportUrl: this.config?.reportUrl ?? '',
              appId: this.config?.appId ?? '',
              ...(preferBeacon === true ? { preferBeacon: true } : {}),
            },
            events,
            signal,
          ),
      });
      if (this.closed || this.closePromise) {
        this.queueManager.dispose();
        this.queueManager = null;
        this.config = null;
        this.contextManager = null;
        this.environment = {};
        this.sampledIn = false;
        this.initializing = false;
        return err(toTrackerError('SDK_CLOSED', 'Tracker 在初始化期间已关闭'));
      }
      this.initialized = true;
    } catch (cause: unknown) {
      this.cleanup();
      this.queueManager?.dispose();
      this.config = null;
      this.contextManager = null;
      this.queueManager = null;
      this.initialized = false;
      this.initializing = false;
      return err(toTrackerError('INVALID_CONFIG', 'Tracker 初始化失败', cause));
    }

    if (this.sampledIn) {
      const initializationPluginCount = this.plugins.length;
      this.beginPluginTransaction(this.cleanups.length);
      for (let index = 0; index < this.plugins.length; index += 1) {
        const plugin = this.plugins[index]!;
        const result = this.applyPlugin(plugin);
        if (!result.ok) {
          this.initializing = false;
          if (this.plugins.length > initializationPluginCount) {
            this.plugins.splice(initializationPluginCount);
          }
          if (index < initializationPluginCount) this.plugins.splice(index, 1);
          this.abortPluginTransaction();
          if (this.closed || this.closePromise) return result;
          // 插件失败时回滚这次初始化，避免留下半套监听器。
          this.cleanup();
          this.queueManager?.dispose();
          this.config = null;
          this.contextManager = null;
          this.environment = {};
          this.sampledIn = false;
          this.initialized = false;
          this.queueManager = null;
          return result;
        }
      }
      this.commitPluginTransaction();
    }
    if (this.closed || this.closePromise) {
      this.initializing = false;
      return err(toTrackerError('SDK_CLOSED', 'Tracker 在初始化期间已关闭'));
    }
    // 插件先注册 hidden listener，使性能最终值等事件能在 Tracker 生命周期 flush 前入队。
    this.installVisibilityListener();
    this.initializing = false;
    return ok(undefined);
  }

  /**
   * 注册一个插件。
   *
   * 初始化前注册的插件会在 `init` 中按注册顺序应用；初始化后注册的插件会立即应用。
   * `name` 必须唯一，插件初始化失败时会回滚本次注册产生的监听器。
   */
  use(plugin: TrackerPlugin): Result<void, TrackerError> {
    if (this.closed || this.closePromise) {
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
    if (this.closed || this.closePromise) {
      return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭'));
    }
    const transactionStart = this.plugins.length;
    this.plugins.push(plugin);
    if (this.initialized && !this.initializing && !this.applyingPlugins && this.sampledIn) {
      const cleanupStart = this.cleanups.length;
      this.beginPluginTransaction(cleanupStart);
      for (let index = transactionStart; index < this.plugins.length; index += 1) {
        const result = this.applyPlugin(this.plugins[index]!);
        if (!result.ok) {
          this.plugins.splice(transactionStart);
          this.abortPluginTransaction();
          return result;
        }
      }
      this.commitPluginTransaction();
    }
    return ok(undefined);
  }

  /** 设置所有后续事件都会带上的公共标签；同名键由本次调用覆盖。 */
  setTags(tags: JsonObject): Result<void, TrackerError> {
    if (this.closed || this.closePromise) {
      return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭'));
    }
    const snapshot = snapshotJsonObject(tags);
    if (!snapshot.ok) return snapshot;
    if (this.closed || this.closePromise) {
      return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭'));
    }
    this.tags = { ...this.tags, ...snapshot.value };
    return ok(undefined);
  }

  /** 设置所有后续事件都会带上的公共扩展字段；同名键由本次调用覆盖。 */
  setExtra(extra: JsonObject): Result<void, TrackerError> {
    if (this.closed || this.closePromise) {
      return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭'));
    }
    const snapshot = snapshotJsonObject(extra);
    if (!snapshot.ok) return snapshot;
    if (this.closed || this.closePromise) {
      return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭'));
    }
    this.extra = { ...this.extra, ...snapshot.value };
    return ok(undefined);
  }

  /**
   * 组装并加入一个事件。
   *
   * 该方法只表示事件已进入内存队列，并不代表服务器已经收到数据；事件会在空闲时
   * 批量发送。未初始化、采样未命中或队列已满时分别返回对应的 `Result`。
   */
  report(input: EventInput): Result<void, TrackerError> {
    return this.reportInternal(input, false);
  }

  private reportInternal(input: EventInput, allowClosing: boolean): Result<void, TrackerError> {
    if (this.closed || (!allowClosing && this.closePromise)) {
      return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭'));
    }
    if (!this.initialized || !this.config || !this.contextManager || !this.queueManager) {
      return err(toTrackerError('NOT_INITIALIZED', 'Tracker 尚未初始化'));
    }
    let eventType: string | undefined;
    try {
      eventType = input?.event_type;
    } catch (cause: unknown) {
      return err(toTrackerError('INVALID_EVENT', 'event_type 读取失败', cause));
    }
    if (typeof eventType !== 'string' || eventType.trim().length === 0) {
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
    const tagsSnapshot = snapshotJsonObject(inputTags ?? {});
    if (!tagsSnapshot.ok) return tagsSnapshot;
    const extraSnapshot = snapshotJsonObject(inputExtra ?? {});
    if (!extraSnapshot.ok) return extraSnapshot;
    const payloadSnapshot = snapshotJsonObject(inputPayload ?? {});
    if (!payloadSnapshot.ok) return payloadSnapshot;
    if (!this.sampledIn) return ok(undefined);

    let event: ReportEvent;
    try {
      const context = this.contextManager.getContext();
      const eventBase: ReportEvent = {
        event_id: generateUUID(),
        app_id: this.config.appId,
        event_type: eventType.trim(),
        timestamp: Date.now(),
        device_id: context.device_id,
        session_id: context.session_id,
        page_url: filterUrl(getPageUrl()),
        ...this.environment,
        sdk_version: SDK_VERSION,
        tags: { ...this.tags, ...tagsSnapshot.value },
        extra: { ...this.extra, ...extraSnapshot.value },
        payload: payloadSnapshot.value,
      };
      const pageTitle = getPageTitle();
      event = pageTitle ? { ...eventBase, page_title: pageTitle } : eventBase;
    } catch (cause: unknown) {
      return err(toTrackerError('INVALID_EVENT', '事件组装失败', cause));
    }

    const transformed = this.applyBeforeReport(event);
    if (!transformed.ok) return transformed;
    if (transformed.value === null) return ok(undefined);
    // input getter、beforeReport 等用户代码可能重入 close；真正入队前必须再次核对状态。
    if (this.closed || (!allowClosing && this.closePromise)) {
      return err(toTrackerError('SDK_CLOSED', 'Tracker 已关闭'));
    }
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
    if (this.closed) {
      return Promise.resolve({
        success: false,
        sent: 0,
        error: toTrackerError('SDK_CLOSED', 'Tracker 已关闭'),
      });
    }
    if (!this.queueManager) {
      return Promise.resolve({
        success: false,
        sent: 0,
        error: toTrackerError('NOT_INITIALIZED', 'Tracker 尚未初始化'),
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
   * 正常关闭提交插件最终指标；flush=false 禁止最终上报并删除当前实例缓存。
   * 数字参数兼容原有超时用法；重复关闭复用 Promise，撤回可升级正在进行的正常关闭。
   */
  close(options: number | CloseOptions = 5000): Promise<void> {
    const timeout = typeof options === 'number' ? options : (options.timeout ?? 5000);
    if (typeof options !== 'number' && options.flush === false) {
      this.discardOnClose = true;
      this.closed = true;
      this.clear(false);
    }
    if (this.closePromise) {
      if (this.discardOnClose) this.finishClosing?.();
      return this.closePromise;
    }

    let resolveClose: (() => void) | undefined;
    this.closePromise = new Promise<void>((resolve) => {
      resolveClose = resolve;
    });

    // 插件 apply 尚未成功返回时，先撤销其监听器和事件，再允许任何最终网络发送。
    this.abortPluginTransaction();
    // cleanup 在关闭标记之前同步执行，让性能插件有最后一次机会把 LCP/CLS
    // 最终值写入队列；JS 单线程保证调用返回前不会插入新的业务任务。
    this.cleanup();
    const queueManager = this.queueManager;
    this.closed = true;

    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      this.cleanup();
      try {
        if (this.discardOnClose) queueManager?.clear(false);
        queueManager?.dispose();
      } catch {
        // 一项释放失败时仍结束关闭，不让宿主的存储或取消异常阻塞调用方。
      }
      this.initialized = false;
      this.initializing = false;
      this.queueManager = null;
      this.releaseReferences();
      this.finishClosing = undefined;
      resolveClose?.();
    };
    this.finishClosing = finish;
    if (this.discardOnClose) {
      finish();
      return this.closePromise;
    }

    let finalFlush: Promise<FlushResult>;
    try {
      finalFlush = queueManager
        ? queueManager.flushForClose(timeout)
        : Promise.resolve({ success: true, sent: 0 });
    } catch (cause: unknown) {
      finalFlush = Promise.resolve({
        success: false,
        sent: 0,
        error: toTrackerError('NETWORK_ERROR', '关闭前刷新队列失败', cause),
      });
    }

    void finalFlush.catch(() => undefined).finally(finish);
    return this.closePromise;
  }

  /** 同步清理实例的兼容别名；不会等待最后一次网络刷新。 */
  destroy(): void {
    void this.close();
  }

  private applyBeforeReport(event: ReportEvent): Result<ReportEvent | null, TrackerError> {
    // 回调拿到 SDK 自有深快照，避免其修改嵌套 tags/extra 后污染全局状态；
    // 即使回调返回 null 或抛错，后续事件仍从未变更的全局快照组装。
    const isolated = snapshotReportEvent(event);
    if (!isolated.ok) return isolated;
    const isolatedEvent = isolated.value;
    const callback = this.config?.beforeReport;
    if (!callback) return isolated;
    const protectedFields = {
      event_id: isolatedEvent.event_id,
      app_id: isolatedEvent.app_id,
      timestamp: isolatedEvent.timestamp,
      device_id: isolatedEvent.device_id,
      session_id: isolatedEvent.session_id,
      sdk_version: isolatedEvent.sdk_version,
    };
    try {
      const result = callback(isolatedEvent);
      if (result === null) return ok(null);
      const candidate: unknown = result === undefined ? isolatedEvent : result;
      const snapshot = snapshotReportEvent(candidate);
      if (!snapshot.ok) return snapshot;
      if (
        snapshot.value.event_id !== protectedFields.event_id ||
        snapshot.value.app_id !== protectedFields.app_id ||
        snapshot.value.timestamp !== protectedFields.timestamp ||
        snapshot.value.device_id !== protectedFields.device_id ||
        snapshot.value.session_id !== protectedFields.session_id ||
        snapshot.value.sdk_version !== protectedFields.sdk_version
      ) {
        return err(toTrackerError('PLUGIN_ERROR', 'beforeReport 不得覆盖保留信封字段'));
      }
      // 回调可能修改 page_url，因此在回调之后再做一次脱敏。
      return snapshotReportEvent({
        ...snapshot.value,
        page_url: filterUrl(snapshot.value.page_url),
      });
    } catch (cause: unknown) {
      return err(toTrackerError('PLUGIN_ERROR', 'beforeReport 执行失败', cause));
    }
  }

  private applyPlugin(plugin: TrackerPlugin): Result<void, TrackerError> {
    const scope: PluginScope = { active: true, committed: false, finalizing: false, cleanups: [] };
    this.pluginTransaction?.scopes.push(scope);
    try {
      const cleanup = plugin.apply(this.createPluginContext(scope));
      if (typeof cleanup === 'function' && !scope.cleanups.includes(cleanup)) {
        scope.cleanups.push(cleanup);
      }
      if (this.closed || this.closePromise) {
        deactivatePluginScope(scope);
        return err(toTrackerError('SDK_CLOSED', 'Tracker 在插件初始化期间已关闭'));
      }
      scope.committed = true;
      this.registerCleanup(() => deactivatePluginScope(scope));
      return ok(undefined);
    } catch (cause: unknown) {
      deactivatePluginScope(scope);
      if (this.closed || this.closePromise) {
        return err(toTrackerError('SDK_CLOSED', 'Tracker 在插件初始化期间已关闭', cause));
      }
      return err(
        toTrackerError('PLUGIN_ERROR', `插件 ${pluginNameSafe(plugin)} 初始化失败`, cause),
      );
    }
  }

  private createPluginContext(scope: PluginScope): PluginContext {
    return {
      report: (input) => {
        if (!scope.active || (scope.finalizing && !scope.committed)) {
          const code = this.closed || this.closePromise ? 'SDK_CLOSED' : 'PLUGIN_ERROR';
          return err(toTrackerError(code, '插件作用域已释放'));
        }
        return this.reportInternal(input, scope.finalizing && scope.committed);
      },
      addListener: (target, type, listener, options) => {
        if (!scope.active || scope.finalizing || this.closed || this.closePromise) {
          return () => undefined;
        }
        const listenerOptions = snapshotListenerOptions(options);
        if (!scope.active || scope.finalizing || this.closed || this.closePromise) {
          return () => undefined;
        }
        const capture =
          typeof listenerOptions === 'boolean'
            ? listenerOptions
            : listenerOptions?.capture === true;
        let addCompleted = false;
        let cleanupRequested = false;
        let removedAfterCompletion = false;
        const cleanup = (): void => {
          if (removedAfterCompletion) return;
          cleanupRequested = true;
          target.removeEventListener(type, listener, capture);
          if (addCompleted) removedAfterCompletion = true;
        };
        scope.cleanups.push(cleanup);
        try {
          target.addEventListener(type, listener, listenerOptions);
        } catch (cause: unknown) {
          addCompleted = true;
          cleanup();
          throw cause;
        }
        addCompleted = true;
        if (
          cleanupRequested ||
          !scope.active ||
          scope.finalizing ||
          this.closed ||
          this.closePromise
        ) {
          cleanup();
        }
        return cleanup;
      },
    };
  }

  private installVisibilityListener(): void {
    if (typeof document === 'undefined') return;
    const listener = (): void => {
      try {
        if (document.visibilityState === 'hidden') {
          // 延迟到当前 visibilitychange 的微任务尾，确保初始化后动态注册的插件
          // 也能先提交最终指标；浏览器冻结页面前仍会完成本轮微任务。
          void Promise.resolve()
            .then(() => this.queueManager?.flush(3000, undefined, true))
            .catch(() => undefined);
        }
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

  /** 开启一次根插件事务；嵌套 use 会加入同一事务，不会单独提交。 */
  private beginPluginTransaction(cleanupStart: number): void {
    const queueManager = this.queueManager;
    if (!queueManager) return;
    this.pluginTransaction = {
      checkpoint: queueManager.beginTransaction(),
      cleanupStart,
      scopes: [],
    };
    this.applyingPlugins = true;
  }

  /** 提交插件监听器与事件，并恢复队列的空闲发送。 */
  private commitPluginTransaction(): void {
    if (!this.pluginTransaction) {
      this.applyingPlugins = false;
      return;
    }
    this.pluginTransaction = null;
    this.applyingPlugins = false;
    this.queueManager?.commitTransaction();
  }

  /**
   * 撤销本轮插件产生的事件和监听器。先把 scope 标为未提交，确保 cleanup 不能补写事件。
   */
  private abortPluginTransaction(): void {
    const transaction = this.pluginTransaction;
    if (!transaction) {
      this.applyingPlugins = false;
      return;
    }
    this.pluginTransaction = null;
    this.applyingPlugins = false;
    for (const scope of transaction.scopes) scope.committed = false;
    this.queueManager?.rollbackTransaction(transaction.checkpoint);
    for (let index = transaction.scopes.length - 1; index >= 0; index -= 1) {
      const scope = transaction.scopes[index];
      if (scope) deactivatePluginScope(scope);
    }
    this.rollbackCleanups(transaction.cleanupStart);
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

  /** 关闭后释放配置、上下文和插件引用，避免长生命周期应用保留用户对象。 */
  private releaseReferences(): void {
    this.config = null;
    this.contextManager = null;
    this.environment = {};
    this.tags = {};
    this.extra = {};
    this.plugins.length = 0;
    this.sampledIn = false;
  }

  /** 注册唯一 cleanup，避免插件同时返回 addListener 的清理函数时重复执行。 */
  private registerCleanup(cleanup: () => void): void {
    if (!this.cleanups.includes(cleanup)) {
      this.cleanups.push(cleanup);
    }
  }

  /** 回滚一次插件事务已经提交到 Tracker 的 scope。 */
  private rollbackCleanups(start: number): void {
    while (this.cleanups.length > start) {
      const cleanup = this.cleanups.pop();
      try {
        cleanup?.();
      } catch {
        // 回滚时继续释放剩余插件作用域。
      }
    }
  }
}

/** 创建一个尚未初始化的 Tracker，适合在应用入口集中配置。 */
export function createTracker(): Tracker {
  return new Tracker();
}

/** 单次读取调用方配置，避免 accessor 重入时反复触发不同副作用。 */
function snapshotConfig(config: TrackerConfig): Result<TrackerConfig, TrackerError> {
  if (!config || typeof config !== 'object') {
    return err(toTrackerError('INVALID_CONFIG', '配置必须是对象'));
  }
  try {
    const appId = config.appId;
    const reportUrl = config.reportUrl;
    const sampleRate = config.sampleRate;
    const beforeReport = config.beforeReport;
    const persistQueue = config.persistQueue;
    return ok({
      appId,
      reportUrl,
      sampleRate,
      ...(beforeReport !== undefined ? { beforeReport } : {}),
      ...(persistQueue !== undefined ? { persistQueue } : {}),
    });
  } catch (cause: unknown) {
    return err(toTrackerError('INVALID_CONFIG', '配置读取失败', cause));
  }
}

function validateConfig(config: TrackerConfig): Result<void, TrackerError> {
  if (!config || typeof config.appId !== 'string' || config.appId.trim().length === 0) {
    return err(toTrackerError('INVALID_CONFIG', 'appId 不能为空'));
  }
  if (typeof config.reportUrl !== 'string' || config.reportUrl.trim().length === 0) {
    return err(toTrackerError('INVALID_CONFIG', 'reportUrl 不能为空'));
  }
  if (!isHttpReportUrl(config.reportUrl.trim())) {
    return err(toTrackerError('INVALID_CONFIG', 'reportUrl 必须是 HTTP(S) 地址或站内相对地址'));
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

function isHttpReportUrl(value: string): boolean {
  try {
    const base =
      typeof location !== 'undefined' && /^https?:$/i.test(location.protocol)
        ? location.href
        : 'https://localhost/';
    const parsed = new URL(value, base);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

function pluginNameSafe(plugin: TrackerPlugin): string {
  try {
    return typeof plugin.name === 'string' ? plugin.name : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * 一次性读取可变 listener options，保证注册与移除使用相同 capture，并避免用户 getter
 * 在两个时点产生不同副作用。属性数量固定，时间复杂度 O(1)。
 */
function snapshotListenerOptions(
  options?: AddEventListenerOptions | boolean,
): AddEventListenerOptions | boolean | undefined {
  if (typeof options === 'boolean' || options === undefined) return options;
  const capture = options.capture === true;
  const once = options.once === true;
  const passive = options.passive === true;
  const signal = options.signal;
  return {
    capture,
    once,
    passive,
    ...(signal !== undefined ? { signal } : {}),
  };
}

/** 逆序释放一次插件 apply 事务内的资源，确保局部失败不会留下监听器。 */
function deactivatePluginScope(scope: PluginScope): void {
  // apply 可能在重入 close 返回后才交回 cleanup；即使 scope 已失活，也要再次排空
  // 这批“迟到”的清理函数。finalizing 才是防止 cleanup 递归重入的唯一锁。
  if (scope.finalizing) return;
  scope.finalizing = true;
  while (scope.cleanups.length > 0) {
    const cleanup = scope.cleanups.pop();
    try {
      cleanup?.();
    } catch {
      // 一个清理函数失败时继续释放其余资源。
    }
  }
  scope.active = false;
  scope.finalizing = false;
}
