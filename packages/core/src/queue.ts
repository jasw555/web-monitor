import { generateId } from '@jasw/tracker-sdk-utils';
import { err, ok, toTrackerError, type TrackerError } from './errors';
import { jsonByteLength, MAX_BATCH_BYTES, snapshotReportEvent, stringByteLength } from './json';
import { safeRead, safeRemove, safeWrite } from './storage';
import type { FlushResult, ReportEvent, Result, StorageLike } from './types';

const BATCH_SIZE = 10;
const MAX_QUEUE_SIZE = 1000;
const MAX_PERSISTED_BYTES = 2 * 1024 * 1024;
const PERSISTENCE_TTL = 7 * 24 * 60 * 60 * 1000;
const MAX_RETRY_ATTEMPTS = 5;
const MAX_RETRY_DELAY = 30_000;
const LEASE_DURATION = 90_000;
const LEASE_REFRESH_INTERVAL = 30_000;
const QUEUE_KEY_PREFIX = '_tracker_queue_v2_';
const LEGACY_QUEUE_KEY_PREFIX = '_tracker_queue_';
const MANIFEST_KEY_PREFIX = '_tracker_queue_manifest_v2_';
const LEASE_KEY_PREFIX = '_tracker_queue_lease_v2_';
const CLAIM_KEY_PREFIX = '_tracker_queue_claim_v2_';

interface PersistedQueue {
  readonly version: 1;
  readonly updated_at: number;
  readonly owner_id?: string;
  readonly lease_until?: number;
  readonly events: readonly ReportEvent[];
}

interface QueueOwner {
  readonly owner_id: string;
  readonly lease_until: number;
}

interface QueueClaim {
  readonly version: 1;
  readonly source_owner: string;
  readonly claimed_by: string;
  readonly claimed_at: number;
  readonly event_ids: readonly string[];
}

interface SerializedEvent {
  readonly json: string;
  readonly bytes: number;
}

export interface QueueCheckpoint {
  readonly retainedEventIds: ReadonlySet<string>;
  readonly hadScheduledUpload: boolean;
  readonly retryAttempts: number;
  readonly activeOperation: number;
}

/** QueueManager 的传输与持久化依赖，由 Tracker 在初始化时注入。 */
export interface QueueManagerOptions {
  readonly appId: string;
  readonly persist: boolean;
  readonly storage: StorageLike;
  /** 可选 owner 命名空间前缀；持久化开启后总会追加随机实例 ID，隔离多实例。 */
  readonly ownerId?: string;
  readonly sendBatch: (
    events: readonly ReportEvent[],
    signal: AbortSignal,
    preferBeacon?: boolean,
  ) => Promise<Result<void, TrackerError>>;
}

/**
 * 管理事件队列、空闲调度、字节受限批次、重试和可选离线持久化。
 *
 * 每次刷新都有独立 operation id；超时会立刻释放公共 flush 锁并使旧 operation 失效，
 * 因而一个不遵守 AbortSignal 的宿主请求迟到后也不能删除新队列数据。持久化键使用
 * 随机 owner 隔离 Tracker 实例，避免同页或跨标签页用整队列快照互相覆盖。
 * 时间复杂度：入队 O(n)（深快照）；刷新 O(n)，n 为本轮事件数据量。
 */
export class QueueManager {
  private readonly appId: string;
  private readonly persist: boolean;
  private readonly storage: StorageLike;
  private readonly ownerId: string | undefined;
  private readonly sendBatch: QueueManagerOptions['sendBatch'];
  private readonly serializedEvents = new WeakMap<ReportEvent, SerializedEvent>();
  private queue: ReportEvent[];
  private preservedQueue: ReportEvent[] = [];
  private _flushPromise: Promise<FlushResult> | null = null;
  private _isFlushing = false;
  private _currentController: AbortController | null = null;
  private currentBatch: readonly ReportEvent[] = [];
  private hiddenFlushPromise: Promise<FlushResult> | null = null;
  private hiddenController: AbortController | null = null;
  private hiddenUploadScheduled = false;
  private queueGeneration = 0;
  private idleHandle: number | ReturnType<typeof setTimeout> | null = null;
  private idleScheduler: 'idle' | 'timeout' | null = null;
  private retryHandle: ReturnType<typeof setTimeout> | null = null;
  private retryAttempts = 0;
  private operationSequence = 0;
  private activeOperation = 0;
  private _isClosed = false;
  private onlineCleanup: (() => void) | null = null;
  private leaseHandle: ReturnType<typeof setInterval> | null = null;
  private leaseUntil = 0;
  private leaseRenewedAt: number | null = null;
  private uploadSuspensions = 0;

  /** 恢复当前实例与可接管的离线事件；构造函数本身不会同步发起网络请求。 */
  constructor(options: QueueManagerOptions) {
    this.appId = options.appId;
    this.persist = options.persist;
    this.storage = options.storage;
    this.ownerId = this.persist ? `${options.ownerId ?? 'queue'}_${generateId(8)}` : undefined;
    this.sendBatch = options.sendBatch;
    this.queue = this.restoreQueue();
    if (this.persist && this.ownerId) {
      this.renewLease();
      this.claimOrphanQueues();
      this.startLeaseHeartbeat();
      this.persistQueue();
    }
    this.installOnlineListener();
    if (this.queue.length > 0) this.scheduleUpload();
  }

  /** 将 JSON-safe 事件深快照后入队；达到条数上限时不覆盖旧事件。 */
  add(event: ReportEvent): Result<void, TrackerError> {
    if (this._isClosed) return err(toTrackerError('SDK_CLOSED', '队列管理器已关闭'));
    this.reconcileClaimedEvents();
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      return err(toTrackerError('QUEUE_FULL', '事件队列已达到上限'));
    }

    const snapshot = snapshotReportEvent(event);
    if (!snapshot.ok) return snapshot;
    if (snapshot.value.app_id !== this.appId) {
      return err(toTrackerError('INVALID_EVENT', '事件 app_id 与队列不一致'));
    }

    this.queue.push(snapshot.value);
    this.persistQueue();
    if (this.retryAttempts >= MAX_RETRY_ATTEMPTS && this.retryHandle === null) {
      this.retryAttempts = 0;
    }
    this.scheduleUpload();
    return ok(undefined);
  }

  /**
   * @internal 记录同步插件安装前仍由本实例持有的事件。
   *
   * 这里不能只保存数组长度：跨标签页接管可能在插件安装期间移除一个旧事件，随后
   * 插件又追加一个新事件，使长度恰好不变。按 event_id 建快照才能只保留事务前事件。
   * 时间复杂度：O(n)，n 为当前内存队列与保留缓存的事件总数。
   */
  createCheckpoint(): QueueCheckpoint {
    const retainedEventIds = new Set(this.queue.map((event) => event.event_id));
    for (const event of this.preservedQueue) retainedEventIds.add(event.event_id);
    return {
      retainedEventIds,
      hadScheduledUpload: this.idleHandle !== null,
      retryAttempts: this.retryAttempts,
      activeOperation: this.activeOperation,
    };
  }

  /**
   * @internal 暂停网络侧效应并返回事务快照；用于插件同步安装的原子提交。
   * 时间复杂度：O(n)，n 为当前内存队列与保留缓存的事件总数。
   */
  beginTransaction(): QueueCheckpoint {
    const checkpoint = this.createCheckpoint();
    this.uploadSuspensions += 1;
    this.cancelScheduledUpload();
    return checkpoint;
  }

  /** @internal 提交事务并恢复空闲调度。时间复杂度 O(1)。 */
  commitTransaction(): void {
    if (this.uploadSuspensions > 0) this.uploadSuspensions -= 1;
    if (this.uploadSuspensions === 0 && this.queue.length > 0) this.scheduleUpload();
  }

  /**
   * @internal 丢弃事务中新加入的事件，然后恢复空闲调度。
   * 时间复杂度：O(n)，n 为当前内存队列与保留缓存的事件总数。
   */
  rollbackTransaction(checkpoint: QueueCheckpoint): void {
    if (this.uploadSuspensions > 0) this.uploadSuspensions -= 1;
    this.rollbackToCheckpoint(checkpoint);
    if (this.uploadSuspensions === 0 && this.queue.length > 0) this.scheduleUpload();
  }

  /**
   * @internal 回滚同步插件安装期间追加的事件，不复活已被其他 owner 接管的旧事件。
   * 时间复杂度：O(n)，n 为当前内存队列与保留缓存的事件总数。
   */
  rollbackToCheckpoint(checkpoint: QueueCheckpoint): void {
    const retainedQueue = this.queue.filter((event) =>
      checkpoint.retainedEventIds.has(event.event_id),
    );
    const retainedPreserved = this.preservedQueue.filter((event) =>
      checkpoint.retainedEventIds.has(event.event_id),
    );
    const queueRemoved = this.queue.length - retainedQueue.length;
    const preservedRemoved = this.preservedQueue.length - retainedPreserved.length;
    const removed = queueRemoved + preservedRemoved;
    // 事务开始前已在发送的前缀不包含后来追加的事件，无需取消；只隔离事务内新建的 operation。
    if (
      queueRemoved > 0 &&
      this._isFlushing &&
      this.activeOperation !== checkpoint.activeOperation
    ) {
      this.invalidateActiveOperation();
    }
    if (!checkpoint.hadScheduledUpload) this.cancelScheduledUpload();
    this.queue = retainedQueue;
    this.preservedQueue = retainedPreserved;
    this.retryAttempts = checkpoint.retryAttempts;
    if (removed > 0) this.persistQueue();
    if (!checkpoint.hadScheduledUpload && this.queue.length > 0) this.scheduleUpload();
  }

  /**
   * 立即发送全部事件；并发调用只在本次调用未完成期间复用 Promise。
   *
   * 批次同时受 10 条和 60 KiB 约束。超时或外部取消会 abort 请求、释放锁并让迟到
   * 结果失效；Promise 始终 resolve。`preferBeacon` 仅供页面隐藏生命周期调用。
   */
  flush(timeout = 5000, externalSignal?: AbortSignal, preferBeacon = false): Promise<FlushResult> {
    if (this.uploadSuspensions > 0) {
      return Promise.resolve({
        success: false,
        sent: 0,
        error: toTrackerError('PLUGIN_ERROR', '插件安装事务完成前不能刷新队列'),
      });
    }
    this.reconcileClaimedEvents();
    if (this._flushPromise) {
      return preferBeacon ? this.flushHiddenTail(timeout, externalSignal) : this._flushPromise;
    }
    if (preferBeacon && this.hiddenFlushPromise) return this.hiddenFlushPromise;
    const preflight = readAbortState(externalSignal);
    if (!preflight.ok) return Promise.resolve(preflight.result);
    if (this.queue.length === 0) return Promise.resolve({ success: true, sent: 0 });

    this.cancelScheduledUpload();
    this.cancelRetry();
    this._currentController?.abort();
    const controller = new AbortController();
    const operation = ++this.operationSequence;
    this.activeOperation = operation;
    this._currentController = controller;
    this._isFlushing = true;

    const state = { sent: 0 };
    const resultPromise = runFlush(
      () => this.uploadAll(controller.signal, state, operation, preferBeacon),
      controller,
      state,
      timeout,
      externalSignal,
    );
    this._flushPromise = resultPromise;
    void resultPromise.then((result) => {
      this.finishFlush(resultPromise, result, controller, operation);
    });
    return resultPromise;
  }

  /** 隐藏时立即提交尚未发起的尾批次，保留普通请求及其独立的 sent 统计。 */
  private flushHiddenTail(timeout: number, externalSignal?: AbortSignal): Promise<FlushResult> {
    if (this.hiddenFlushPromise) return this.hiddenFlushPromise;
    const preflight = readAbortState(externalSignal);
    if (!preflight.ok) return Promise.resolve(preflight.result);
    const excluded = new Set(this.currentBatch);
    if (!this.queue.some((event) => !excluded.has(event))) {
      return Promise.resolve({ success: true, sent: 0 });
    }

    const generation = this.queueGeneration;
    const controller = new AbortController();
    this.hiddenController = controller;
    const state = { sent: 0 };
    const promise = runFlush(
      () => this.uploadHiddenTail(controller.signal, generation, excluded, state),
      controller,
      state,
      timeout,
      externalSignal,
    );
    this.hiddenFlushPromise = promise;
    void promise.then((result) => {
      if (this.hiddenFlushPromise !== promise) return;
      this.hiddenFlushPromise = null;
      this.hiddenController = null;
      if (!result.success) controller.abort();
      if (!this._flushPromise && !this._isClosed && this.queue.length > 0) {
        if (!result.success && isRetryable(result)) this.scheduleRetry();
        else this.scheduleUpload();
      }
    });
    return promise;
  }

  private async uploadHiddenTail(
    signal: AbortSignal,
    generation: number,
    excluded: ReadonlySet<ReportEvent>,
    state: { sent: number },
  ): Promise<FlushResult> {
    while (true) {
      this.reconcileClaimedEvents();
      if (signal.aborted || generation !== this.queueGeneration) return abortedResult(state.sent);
      const pending = this.queue.filter((event) => !excluded.has(event));
      if (pending.length === 0) return { success: true, sent: state.sent };
      const batch = this.createBatch(pending);
      if (batch.length === 0) {
        return {
          success: false,
          sent: state.sent,
          error: toTrackerError('INVALID_EVENT', '队首事件超过批次字节限制'),
        };
      }
      const result = await this.sendBatch(batch, signal, true);
      this.reconcileClaimedEvents();
      if (signal.aborted || generation !== this.queueGeneration) return abortedResult(state.sent);
      if (!result.ok) return { success: false, sent: state.sent, error: result.error };
      const acknowledged = new Set(batch);
      this.queue = this.queue.filter((event) => !acknowledged.has(event));
      state.sent += batch.length;
      this.persistQueue();
    }
  }

  /**
   * @internal 关闭阶段取消调用方可控的旧 flush，并以独立超时执行最终刷新。
   * 请求可能已经到达服务端，因此协议仍要求后端按 event_id 幂等去重。
   */
  flushForClose(timeout = 5000): Promise<FlushResult> {
    this.invalidateActiveOperation();
    return this.flush(timeout);
  }

  /** 清空内存并取消当前请求；`persist=true` 时保留当前实例的离线快照。 */
  clear(persist = false): void {
    this.invalidateActiveOperation();
    this.cancelScheduledUpload();
    this.cancelRetry();
    if (persist && this.persist) this.preservedQueue = this.restoreQueue();
    else this.preservedQueue = [];
    this.queue = [];
    if (persist && this.persist) {
      // 先恢复再核销接管标记，避免删除失败留下的旧 source 把已接管事件带回内存。
      this.reconcileClaimedEvents();
    } else {
      safeRemove(this.storage, this.storageKey());
      if (this.ownerId) safeRemove(this.storage, this.claimKeyForOwner(this.ownerId));
      if (this.restoreLegacyQueue() !== null) safeRemove(this.storage, this.legacyStorageKey());
    }
  }

  /** 停止新事件、网络调度及 online 监听，同时保留可恢复离线缓存。 */
  dispose(): void {
    if (this._isClosed) return;
    this._isClosed = true;
    this.clear(true);
    this.onlineCleanup?.();
    this.onlineCleanup = null;
    this.stopLeaseHeartbeat();
    this.releaseLease();
  }

  private async uploadAll(
    signal: AbortSignal,
    state: { sent: number },
    operation: number,
    preferBeacon: boolean,
  ): Promise<FlushResult> {
    while (this.queue.length > 0) {
      // hidden 通道只发送在途批次之外的事件；普通通道等其结束后再继续，避免重复取批。
      if (this.hiddenFlushPromise) await this.hiddenFlushPromise;
      this.reconcileClaimedEvents();
      if (!this.isOperationActive(operation, signal)) return abortedResult(state.sent);
      if (this.queue.length === 0) break;
      const batch = this.createBatch();
      if (batch.length === 0) {
        return {
          success: false,
          sent: state.sent,
          error: toTrackerError('INVALID_EVENT', '队首事件超过批次字节限制'),
        };
      }

      this.currentBatch = batch;
      const result = await this.sendBatch(batch, signal, preferBeacon);
      this.reconcileClaimedEvents();
      if (!this.isOperationActive(operation, signal)) return abortedResult(state.sent);
      if (!result.ok) return { success: false, sent: state.sent, error: result.error };

      // add 只会追加，仍校验前缀 ID，防止未来队列策略变化引入迟到删除。
      if (!batch.every((event, index) => this.queue[index]?.event_id === event.event_id)) {
        return abortedResult(state.sent);
      }
      this.queue.splice(0, batch.length);
      if (this.currentBatch === batch) this.currentBatch = [];
      state.sent += batch.length;
      this.persistQueue();
    }
    return { success: true, sent: state.sent };
  }

  /** 按条数和序列化字节数生成一个前缀批次，时间复杂度 O(k)，k <= 10。 */
  private createBatch(events: readonly ReportEvent[] = this.queue): ReportEvent[] {
    const batch: ReportEvent[] = [];
    let bytes = jsonByteLength({ app_id: this.appId, events: [] });
    for (const event of events) {
      if (batch.length >= BATCH_SIZE) break;
      const nextBytes = this.serializeEvent(event).bytes + (batch.length > 0 ? 1 : 0);
      if (bytes + nextBytes > MAX_BATCH_BYTES) break;
      batch.push(event);
      bytes += nextBytes;
    }
    return batch;
  }

  private finishFlush(
    promise: Promise<FlushResult>,
    result: FlushResult,
    controller: AbortController,
    operation: number,
  ): void {
    if (this._flushPromise !== promise) return;

    this._flushPromise = null;
    this._isFlushing = false;
    this.currentBatch = [];
    if (this.activeOperation === operation) this.activeOperation = 0;
    if (this._currentController === controller) this._currentController = null;
    if (!result.success) controller.abort();

    if (result.success) {
      this.retryAttempts = 0;
      if (!this._isClosed && this.persist && this.ownerId) {
        try {
          this.claimOrphanQueues();
        } catch {
          // 存储接管失败不改变已完成的网络结果，下一次心跳会重试。
        }
      }
      if (!this._isClosed && this.queue.length > 0) this.scheduleUpload();
      return;
    }
    if (!this._isClosed && this.queue.length > 0 && isRetryable(result)) this.scheduleRetry();
  }

  private invalidateActiveOperation(): void {
    this.queueGeneration += 1;
    this.hiddenController?.abort();
    this.hiddenController = null;
    this.hiddenFlushPromise = null;
    this.currentBatch = [];
    this.activeOperation = 0;
    this._currentController?.abort();
    this._currentController = null;
    // clear/dispose 是显式的代际边界：旧请求即使忽略 abort 永不 settle，
    // 新事件也不应继续复用它的 flush Promise。旧 result 会因 Promise 身份
    // 和 operation id 校验被忽略，不会删除新队列数据。
    this._flushPromise = null;
    this._isFlushing = false;
  }

  private isOperationActive(operation: number, signal: AbortSignal): boolean {
    return !signal.aborted && this.activeOperation === operation;
  }

  private scheduleUpload(): void {
    if (this._isClosed || this.queue.length === 0 || this.uploadSuspensions > 0) return;
    if (isPageHidden()) {
      if (!this.hiddenUploadScheduled) {
        this.hiddenUploadScheduled = true;
        // 原生事件可能在监听器之间执行微任务；后装 listener 的新增事件需自行刷新。
        // 构造/插件安装仍同步结束后才进入传输，失败事务可在此之前撤销事件。
        void Promise.resolve()
          .then(() => {
            this.hiddenUploadScheduled = false;
            if (this._isClosed || this.uploadSuspensions > 0) return;
            if (isPageHidden()) return this.flush(3000, undefined, true);
            this.scheduleUpload();
          })
          .catch(() => undefined);
      }
      return;
    }
    if (
      this.idleHandle !== null ||
      this.retryHandle !== null ||
      this._isFlushing ||
      this.hiddenFlushPromise !== null
    ) {
      return;
    }
    const idle = (
      globalThis as typeof globalThis & {
        requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
      }
    ).requestIdleCallback;
    if (typeof idle === 'function') {
      let callbackCalled = false;
      try {
        const handle = idle(
          () => {
            callbackCalled = true;
            this.idleHandle = null;
            this.idleScheduler = null;
            void this.flush();
          },
          { timeout: 1000 },
        );
        if (!callbackCalled && typeof handle === 'number') {
          this.idleHandle = handle;
          this.idleScheduler = 'idle';
          return;
        }
        if (callbackCalled) return;
      } catch {
        // 非标准 idle 实现失败时使用普通定时器。
      }
    }
    this.scheduleFallbackUpload();
  }

  private scheduleFallbackUpload(): void {
    if (this._isClosed || this.idleHandle !== null || this._isFlushing) return;
    this.idleScheduler = 'timeout';
    this.idleHandle = setTimeout(() => {
      this.idleHandle = null;
      this.idleScheduler = null;
      void this.flush();
    }, 0);
  }

  private cancelScheduledUpload(): void {
    if (this.idleHandle === null) return;
    const handle = this.idleHandle;
    const scheduler = this.idleScheduler;
    this.idleHandle = null;
    this.idleScheduler = null;
    const cancelIdle = (
      globalThis as typeof globalThis & { cancelIdleCallback?: (handle: number) => void }
    ).cancelIdleCallback;
    if (scheduler === 'idle') {
      if (typeof handle === 'number' && typeof cancelIdle === 'function') cancelIdle(handle);
      return;
    }
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }

  /** 网络失败按 1s、2s、4s…退避，最多自动尝试五轮并把单次延迟限制为 30s。 */
  private scheduleRetry(): void {
    if (this.retryHandle !== null || this.retryAttempts >= MAX_RETRY_ATTEMPTS) return;
    const delay = Math.min(1000 * 2 ** this.retryAttempts, MAX_RETRY_DELAY);
    this.retryAttempts += 1;
    this.retryHandle = setTimeout(() => {
      this.retryHandle = null;
      if (!this._isClosed && this.queue.length > 0) void this.flush();
    }, delay);
  }

  private cancelRetry(): void {
    if (this.retryHandle === null) return;
    clearTimeout(this.retryHandle);
    this.retryHandle = null;
  }

  private installOnlineListener(): void {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    const listener = (): void => {
      this.cancelRetry();
      this.retryAttempts = 0;
      if (!this._isClosed && this.queue.length > 0) void this.flush();
    };
    try {
      window.addEventListener('online', listener);
      this.onlineCleanup = () => window.removeEventListener('online', listener);
    } catch {
      this.onlineCleanup = null;
    }
  }

  private storageKey(): string {
    return this.storageKeyForOwner(this.ownerId);
  }

  private restoreQueue(): ReportEvent[] {
    return this.restoreQueueAt(this.storageKey());
  }

  private restoreQueueAt(key: string): ReportEvent[] {
    if (!this.persist) return [];
    const stored = safeRead(this.storage, key);
    return stored ? this.restoreStoredQueue(stored, key) : [];
  }

  private restoreStoredQueue(stored: string, key: string): ReportEvent[] {
    if (stringByteLength(stored) > MAX_PERSISTED_BYTES) return [];
    try {
      const parsed: unknown = JSON.parse(stored);
      const events = persistedEvents(parsed);
      if (!events) return [];
      if (!Array.isArray(parsed) && isExpiredEnvelope(parsed)) {
        safeRemove(this.storage, key);
        return [];
      }
      const restored: ReportEvent[] = [];
      for (const item of events) {
        const snapshot = snapshotReportEvent(item);
        if (snapshot.ok && snapshot.value.app_id === this.appId) restored.push(snapshot.value);
        if (restored.length >= MAX_QUEUE_SIZE) break;
      }
      return restored;
    } catch {
      return [];
    }
  }

  /**
   * 读取首版共享 key。只有至少一条事件能证明属于当前 app 时才迁移，避免恶意或
   * 特殊 appId 把另一个 v2 命名空间误当成 legacy key 删除。
   */
  private restoreLegacyQueue(): ReportEvent[] | null {
    const key = this.legacyStorageKey();
    if (
      key.startsWith(QUEUE_KEY_PREFIX) ||
      key.startsWith(MANIFEST_KEY_PREFIX) ||
      key.startsWith(LEASE_KEY_PREFIX) ||
      key.startsWith(CLAIM_KEY_PREFIX)
    ) {
      return null;
    }
    const stored = safeRead(this.storage, key);
    if (!stored || stringByteLength(stored) > MAX_PERSISTED_BYTES) return null;
    try {
      const parsed: unknown = JSON.parse(stored);
      const items = persistedEvents(parsed);
      if (!items) return null;
      const restored: ReportEvent[] = [];
      for (const item of items) {
        const snapshot = snapshotReportEvent(item);
        if (snapshot.ok && snapshot.value.app_id === this.appId) restored.push(snapshot.value);
        if (restored.length >= MAX_QUEUE_SIZE) break;
      }
      if (restored.length === 0) return null;
      return !Array.isArray(parsed) && isExpiredEnvelope(parsed) ? [] : restored;
    } catch {
      return null;
    }
  }

  private persistQueue(): boolean {
    if (!this.persist) return false;
    this.reconcileClaimedEvents();
    if (this.ownerId) this.renewLease();
    return this.writeQueueSnapshot();
  }

  /** 不触发 ownership reconcile 的底层快照写入，供 tombstone 核销避免递归。 */
  private writeQueueSnapshot(): boolean {
    const allEvents = dedupeEvents([...this.preservedQueue, ...this.queue]);
    const combined = allEvents.slice(-MAX_QUEUE_SIZE);
    const envelope: PersistedQueue = {
      version: 1,
      updated_at: Date.now(),
      ...(this.ownerId ? { owner_id: this.ownerId, lease_until: this.leaseUntil } : {}),
      events: [],
    };
    const serializedEnvelope = JSON.stringify(envelope);
    const fitted = this.fitPersistenceLimit(combined, stringByteLength(serializedEnvelope));
    // clear(true) 明确要求保留既有缓存；空间不足时宁可只让新事件留在内存等待发送，
    // 也不能用一次后续 report 静默挤掉 preservedQueue 中的旧离线事件。
    if (
      this.preservedQueue.length > 0 &&
      (allEvents.length > MAX_QUEUE_SIZE || fitted.length !== allEvents.length)
    ) {
      return false;
    }
    // events 是信封最后一个字段，保留其左方括号并拼接不可变事件快照。
    // 每次 add 仍立即落盘；缓存只省去旧事件的重复序列化，不增加崩溃丢失窗口。
    const value = `${serializedEnvelope.slice(0, -2)}${fitted
      .map((event) => this.serializeEvent(event).json)
      .join(',')}]}`;
    return safeWrite(this.storage, this.storageKey(), value);
  }

  /** 队列只保存自有深快照；WeakMap 不会延长已发送事件的生命周期。 */
  private serializeEvent(event: ReportEvent): SerializedEvent {
    const cached = this.serializedEvents.get(event);
    if (cached) return cached;
    const json = JSON.stringify(event);
    const serialized = { json, bytes: stringByteLength(json) };
    this.serializedEvents.set(event, serialized);
    return serialized;
  }

  /** 优先保留最新完整事件；字节统计复用缓存，避免反复扫描历史 payload。 */
  private fitPersistenceLimit(
    events: readonly ReportEvent[],
    envelopeBytes: number,
  ): ReportEvent[] {
    const result: ReportEvent[] = [];
    let bytes = envelopeBytes;
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (!event) continue;
      const next = this.serializeEvent(event).bytes + (result.length > 0 ? 1 : 0);
      if (bytes + next > MAX_PERSISTED_BYTES) break;
      bytes += next;
      result.push(event);
    }
    return result.reverse();
  }

  private storageKeyForOwner(ownerId?: string): string {
    return `${this.ownerKeyPrefix()}${ownerId ?? 'queue'}`;
  }

  private legacyStorageKey(): string {
    return `${LEGACY_QUEUE_KEY_PREFIX}${this.appId}`;
  }

  private ownerKeyPrefix(): string {
    return `${QUEUE_KEY_PREFIX}${this.appId.length}:${this.appId}:`;
  }

  private manifestKey(): string {
    return `${MANIFEST_KEY_PREFIX}${this.appId.length}:${this.appId}`;
  }

  private leaseKeyForOwner(ownerId: string): string {
    return `${LEASE_KEY_PREFIX}${this.appId.length}:${this.appId}:${ownerId}`;
  }

  private claimKeyForOwner(ownerId: string): string {
    return `${this.claimKeyPrefix()}${ownerId}`;
  }

  private claimKeyPrefix(): string {
    return `${CLAIM_KEY_PREFIX}${this.appId.length}:${this.appId}:`;
  }

  /**
   * 接管租约已过期或明确 dispose 的其他 tab 队列，并删除旧 owner key。
   * 活跃 tab 的 lease 会被跳过；时间复杂度 O(o + n)，o 为 owner 数，n 为孤儿事件数。
   */
  private claimOrphanQueues(): number {
    if (!this.ownerId) return 0;
    const now = Date.now();
    this.cleanupExpiredClaims(now);
    const owners = this.readOwners();
    const leases = new Map(owners.map((owner) => [owner.owner_id, owner.lease_until]));
    const ownerIds = new Set(owners.map((owner) => owner.owner_id));
    for (const ownerId of this.enumerateOwnerIds()) ownerIds.add(ownerId);

    const knownEventIds = new Set(
      [...this.preservedQueue, ...this.queue].map((event) => event.event_id),
    );
    let added = 0;
    let writeFailed = false;
    for (const ownerId of ownerIds) {
      if (ownerId === this.ownerId) continue;
      const key = this.storageKeyForOwner(ownerId);
      const claimKey = this.claimKeyForOwner(ownerId);
      const existingClaimRead = readStorageValue(this.storage, claimKey);
      if (!existingClaimRead.ok) continue;
      const existingClaim =
        existingClaimRead.value === null ? null : parseQueueClaim(existingClaimRead.value, ownerId);
      if (existingClaimRead.value !== null && !existingClaim) safeRemove(this.storage, claimKey);
      // 同一次成功读取同时用于租约和事件恢复；读取失败时保守保留来源 key。
      const sourceRead = readStorageValue(this.storage, key);
      if (!sourceRead.ok || sourceRead.value === null) continue;
      const stored = sourceRead.value;
      const leaseKey = this.leaseKeyForOwner(ownerId);
      const independentLeaseRead = readStorageValue(this.storage, leaseKey);
      if (!independentLeaseRead.ok) continue;
      const envelopeLease = readEnvelopeLease(stored);
      const leaseUntil = Math.max(
        normalizeLease(leases.get(ownerId), now),
        normalizeLease(envelopeLease, now),
        normalizeLease(readLease(independentLeaseRead.value), now),
      );
      if (leaseUntil > now) continue;

      const restoredSource = this.restoreStoredQueue(stored, key);
      const previouslyClaimedIds = new Set(existingClaim?.event_ids ?? []);
      const restored = restoredSource.filter((event) => !previouslyClaimedIds.has(event.event_id));
      const sourceEventIds = [
        ...new Set([
          ...(existingClaim?.event_ids ?? []),
          ...restored.map((event) => event.event_id),
        ]),
      ];
      const orphanEventIds = new Set<string>();
      const uniqueEvents = restored.filter((event) => {
        if (knownEventIds.has(event.event_id) || orphanEventIds.has(event.event_id)) return false;
        orphanEventIds.add(event.event_id);
        return true;
      });
      if (restoredSource.length === 0) {
        safeRemove(this.storage, key);
        safeRemove(this.storage, this.leaseKeyForOwner(ownerId));
        this.writeOwners(this.readOwners().filter((owner) => owner.owner_id !== ownerId));
        continue;
      }
      if (restored.length === 0) {
        // tombstone 已覆盖 source 中的全部事件。保留 source 直到原 owner 核销标记，
        // 避免检查与删除之间的新写入被 localStorage 非原子竞态抹掉。
        safeRemove(this.storage, leaseKey);
        this.writeOwners(this.readOwners().filter((owner) => owner.owner_id !== ownerId));
        continue;
      }
      // 当前内存队列优先。容量不足时保留完整孤儿 key，等正在发送的批次释放空间后
      // 再由下一次心跳接管，避免为了限流静默丢弃离线事件。
      if (!this.canPersistClaim(uniqueEvents)) continue;
      const queueStart = this.queue.length;
      this.queue.push(...uniqueEvents);
      if (!this.persistQueue()) {
        this.queue.splice(queueStart);
        writeFailed = true;
        break;
      }
      // localStorage 没有 CAS；删除来源前至少复核快照没有被旧 owner 更新。
      const latestSource = readStorageValue(this.storage, key);
      const latestLease = readStorageValue(this.storage, leaseKey);
      const commitNow = Date.now();
      if (
        !latestSource.ok ||
        latestSource.value !== stored ||
        !latestLease.ok ||
        latestLease.value !== independentLeaseRead.value ||
        normalizeLease(readLease(latestLease.value), commitNow) > commitNow
      ) {
        this.queue.splice(queueStart);
        this.persistQueue();
        continue;
      }
      const claim: QueueClaim = {
        version: 1,
        source_owner: ownerId,
        claimed_by: this.ownerId,
        claimed_at: now,
        event_ids: sourceEventIds,
      };
      if (!safeWrite(this.storage, claimKey, JSON.stringify(claim))) {
        this.queue.splice(queueStart);
        this.persistQueue();
        writeFailed = true;
        break;
      }
      for (const event of uniqueEvents) knownEventIds.add(event.event_id);
      added += uniqueEvents.length;
      // source 暂留并由 tombstone 栅栏；原 owner 会按 event_id 核销，死亡 owner 则由 TTL 清理。
      safeRemove(this.storage, leaseKey);
      this.writeOwners(this.readOwners().filter((owner) => owner.owner_id !== ownerId));
    }

    if (!writeFailed) {
      const legacyEvents = this.restoreLegacyQueue();
      const legacyEventIds = new Set<string>();
      const uniqueLegacyEvents = (legacyEvents ?? []).filter((event) => {
        if (knownEventIds.has(event.event_id) || legacyEventIds.has(event.event_id)) return false;
        legacyEventIds.add(event.event_id);
        return true;
      });
      if (
        legacyEvents &&
        this.queue.length + uniqueLegacyEvents.length <= MAX_QUEUE_SIZE &&
        this.canPersistClaim(uniqueLegacyEvents)
      ) {
        this.queue.push(...uniqueLegacyEvents);
        added += uniqueLegacyEvents.length;
        if (legacyEvents.length === 0 || this.persistQueue()) {
          safeRemove(this.storage, this.legacyStorageKey());
        }
      }
    }

    return added;
  }

  /** 只有当前队列与待接管事件能完整落入目标快照时才允许删除来源 key。 */
  private canPersistClaim(additions: readonly ReportEvent[]): boolean {
    const combined = dedupeEvents([...this.preservedQueue, ...this.queue, ...additions]);
    if (combined.length > MAX_QUEUE_SIZE) return false;
    const envelope: PersistedQueue = {
      version: 1,
      updated_at: Date.now(),
      ...(this.ownerId ? { owner_id: this.ownerId, lease_until: this.leaseUntil } : {}),
      events: [],
    };
    return this.fitPersistenceLimit(combined, jsonByteLength(envelope)).length === combined.length;
  }

  private renewLease(): void {
    if (!this.ownerId || this._isClosed) return;
    const now = Date.now();
    // 普通入队复用最近心跳的租约；时间回拨或到达心跳周期时重新写入。
    if (
      this.leaseRenewedAt !== null &&
      now >= this.leaseRenewedAt &&
      now - this.leaseRenewedAt < LEASE_REFRESH_INTERVAL
    ) {
      return;
    }
    this.leaseUntil = now + LEASE_DURATION;
    const owners = this.readOwners().filter((owner) => owner.owner_id !== this.ownerId);
    owners.push({ owner_id: this.ownerId, lease_until: this.leaseUntil });
    this.writeOwners(owners);
    if (safeWrite(this.storage, this.leaseKeyForOwner(this.ownerId), String(this.leaseUntil))) {
      this.leaseRenewedAt = now;
    }
  }

  private releaseLease(): void {
    if (!this.persist || !this.ownerId) return;
    this.leaseUntil = 0;
    const owners = this.readOwners().filter((owner) => owner.owner_id !== this.ownerId);
    owners.push({ owner_id: this.ownerId, lease_until: 0 });
    this.writeOwners(owners);
    safeRemove(this.storage, this.leaseKeyForOwner(this.ownerId));

    const stored = safeRead(this.storage, this.storageKey());
    if (!stored) return;
    try {
      const parsed: unknown = JSON.parse(stored);
      if (isRecord(parsed) && parsed.version === 1 && Array.isArray(parsed.events)) {
        safeWrite(this.storage, this.storageKey(), JSON.stringify({ ...parsed, lease_until: 0 }));
      }
    } catch {
      // 旧格式或损坏数据仍可由下一个实例按无租约孤儿处理。
    }
  }

  private startLeaseHeartbeat(): void {
    if (!this.ownerId || this.leaseHandle !== null) return;
    this.leaseHandle = setInterval(() => {
      this.reconcileClaimedEvents();
      this.renewLease();
      const claimed = this.claimOrphanQueues();
      if (claimed === 0) return;
      this.scheduleUpload();
    }, LEASE_REFRESH_INTERVAL);
  }

  private stopLeaseHeartbeat(): void {
    if (this.leaseHandle === null) return;
    clearInterval(this.leaseHandle);
    this.leaseHandle = null;
  }

  private readOwners(): QueueOwner[] {
    const stored = safeRead(this.storage, this.manifestKey());
    if (!stored) return [];
    try {
      const parsed: unknown = JSON.parse(stored);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isQueueOwner).slice(-MAX_QUEUE_SIZE);
    } catch {
      return [];
    }
  }

  private writeOwners(owners: readonly QueueOwner[]): void {
    if (owners.length === 0) safeRemove(this.storage, this.manifestKey());
    else safeWrite(this.storage, this.manifestKey(), JSON.stringify(owners));
  }

  /** Storage 支持 key/length 时可发现 manifest 丢失后残留的 owner 队列。 */
  private enumerateOwnerIds(): string[] {
    return this.enumerateIds(this.ownerKeyPrefix());
  }

  /** 清理已无人恢复且超过离线 TTL 的接管标记，防止小键无限累积。 */
  private cleanupExpiredClaims(now: number): void {
    for (const ownerId of this.enumerateIds(this.claimKeyPrefix())) {
      const key = this.claimKeyForOwner(ownerId);
      const stored = readStorageValue(this.storage, key);
      if (!stored.ok || stored.value === null) continue;
      const claim = parseQueueClaim(stored.value, ownerId);
      if (!claim) {
        safeRemove(this.storage, key);
        continue;
      }
      if (!isExpiredClaim(claim, now)) continue;
      const sourceKey = this.storageKeyForOwner(ownerId);
      const source = readStorageValue(this.storage, sourceKey);
      if (!source.ok) continue;
      if (source.value === null) {
        safeRemove(this.storage, key);
        continue;
      }
      const sourceEvents = this.restoreStoredQueue(source.value, sourceKey);
      const claimedIds = new Set(claim.event_ids);
      if (sourceEvents.every((event) => claimedIds.has(event.event_id))) {
        safeRemove(this.storage, sourceKey);
        const sourceAfterRemoval = readStorageValue(this.storage, sourceKey);
        // safeRemove 会吞掉 storage 异常；只有三态重读明确确认来源已不存在，才能删除
        // tombstone。否则已发送事件会重新成为无栅栏孤儿并被再次接管。
        if (!sourceAfterRemoval.ok || sourceAfterRemoval.value !== null) continue;
        safeRemove(this.storage, key);
        safeRemove(this.storage, this.leaseKeyForOwner(ownerId));
        this.writeOwners(this.readOwners().filter((owner) => owner.owner_id !== ownerId));
      }
    }
  }

  /**
   * 处理其他标签页留下的显式接管标记，只剔除已被接管的 event_id。
   * 新标记之后产生的事件会保留；读取失败或 storage 被清空时也不会误删内存数据。
   */
  private reconcileClaimedEvents(): number {
    if (!this.persist || !this.ownerId) return 0;
    const key = this.claimKeyForOwner(this.ownerId);
    const stored = readStorageValue(this.storage, key);
    if (!stored.ok || stored.value === null) return 0;
    const claim = parseQueueClaim(stored.value, this.ownerId);
    if (!claim) {
      safeRemove(this.storage, key);
      return 0;
    }

    const claimedIds = new Set(claim.event_ids);
    const queueLength = this.queue.length;
    const preservedLength = this.preservedQueue.length;
    this.queue = this.queue.filter((event) => !claimedIds.has(event.event_id));
    this.preservedQueue = this.preservedQueue.filter((event) => !claimedIds.has(event.event_id));
    const removed =
      queueLength - this.queue.length + (preservedLength - this.preservedQueue.length);
    if (removed > 0 && (this._isFlushing || this.hiddenFlushPromise)) {
      this.invalidateActiveOperation();
    }
    // 先把过滤后的权威快照落盘，再删除 tombstone；写入失败时保留标记供下次重试。
    if (this.writeQueueSnapshot()) safeRemove(this.storage, key);
    return removed;
  }

  private enumerateIds(prefix: string): string[] {
    const ownerIds: string[] = [];
    try {
      const length = this.storage.length;
      if (
        typeof length !== 'number' ||
        !Number.isInteger(length) ||
        typeof this.storage.key !== 'function'
      ) {
        return ownerIds;
      }
      for (let index = 0; index < length; index += 1) {
        const key = this.storage.key(index);
        if (key?.startsWith(prefix)) ownerIds.push(key.slice(prefix.length));
      }
    } catch {
      return ownerIds;
    }
    return ownerIds;
  }
}

function isPageHidden(): boolean {
  try {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  } catch {
    return false;
  }
}

/** 两个传输通道共用超时、取消和异常隔离，完成后统一释放监听器及定时器。 */
function runFlush(
  upload: () => Promise<FlushResult>,
  controller: AbortController,
  state: { readonly sent: number },
  timeout: number,
  externalSignal?: AbortSignal,
): Promise<FlushResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const interruptTask = new Promise<FlushResult>((resolve) => {
    let interrupted = false;
    const interrupt = (code: 'TIMEOUT' | 'ABORTED', message: string): void => {
      if (interrupted) return;
      interrupted = true;
      resolve({ success: false, sent: state.sent, error: toTrackerError(code, message) });
      controller.abort();
    };
    onAbort = () => interrupt('ABORTED', '上报请求已取消');
    controller.signal.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(
      () => interrupt('TIMEOUT', '上报请求超时'),
      Number.isFinite(timeout) ? Math.max(0, timeout) : 5000,
    );
    try {
      externalSignal?.addEventListener('abort', onAbort, { once: true });
    } catch {
      interrupt('ABORTED', '上报请求取消监听失败');
    }
  });
  const uploadTask = upload().catch((cause: unknown): FlushResult => ({
    success: false,
    sent: state.sent,
    error: toTrackerError('NETWORK_ERROR', '队列刷新失败', cause),
  }));
  const promise = Promise.race([uploadTask, interruptTask]);
  void promise.then(() => {
    if (timer !== undefined) clearTimeout(timer);
    if (!onAbort) return;
    controller.signal.removeEventListener('abort', onAbort);
    try {
      externalSignal?.removeEventListener('abort', onAbort);
    } catch {
      // 受限宿主的 Signal 清理失败不影响已经确定的结果。
    }
  });
  return promise;
}

type StorageReadResult =
  { readonly ok: true; readonly value: string | null } | { readonly ok: false };

/** 与 safeRead 不同，此处保留“读取异常”和“明确不存在”的区别。 */
function readStorageValue(storage: StorageLike, key: string): StorageReadResult {
  try {
    return { ok: true, value: storage.getItem(key) };
  } catch {
    return { ok: false };
  }
}

function parseQueueClaim(stored: string, ownerId: string): QueueClaim | null {
  try {
    const parsed: unknown = JSON.parse(stored);
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      parsed.source_owner !== ownerId ||
      typeof parsed.claimed_by !== 'string' ||
      parsed.claimed_by.length === 0 ||
      typeof parsed.claimed_at !== 'number' ||
      !Number.isFinite(parsed.claimed_at) ||
      !Array.isArray(parsed.event_ids) ||
      parsed.event_ids.length === 0 ||
      parsed.event_ids.length > MAX_QUEUE_SIZE ||
      !parsed.event_ids.every((eventId) => typeof eventId === 'string' && eventId.length > 0)
    ) {
      return null;
    }
    return {
      version: 1,
      source_owner: parsed.source_owner,
      claimed_by: parsed.claimed_by,
      claimed_at: parsed.claimed_at,
      event_ids: parsed.event_ids,
    };
  } catch {
    return null;
  }
}

function isExpiredClaim(claim: QueueClaim, now: number): boolean {
  const age = now - claim.claimed_at;
  return !Number.isFinite(age) || age < 0 || age > PERSISTENCE_TTL;
}

function readAbortState(
  signal?: AbortSignal,
): { readonly ok: true } | { readonly ok: false; readonly result: FlushResult } {
  try {
    return signal?.aborted ? { ok: false, result: abortedResult(0) } : { ok: true };
  } catch {
    return {
      ok: false,
      result: {
        success: false,
        sent: 0,
        error: toTrackerError('ABORTED', '上报请求取消状态读取失败'),
      },
    };
  }
}

function abortedResult(sent: number): FlushResult {
  return { success: false, sent, error: toTrackerError('ABORTED', '上报请求已取消') };
}

function isRetryable(result: FlushResult): boolean {
  const code = result.error?.code;
  return code === 'NETWORK_ERROR' || code === 'TIMEOUT' || code === 'UNSUPPORTED_TRANSPORT';
}

function persistedEvents(value: unknown): readonly unknown[] | null {
  if (Array.isArray(value)) return value;
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.events)) return null;
  return value.events;
}

function isExpiredEnvelope(value: unknown): boolean {
  if (!isRecord(value) || typeof value.updated_at !== 'number') return true;
  const age = Date.now() - value.updated_at;
  return !Number.isFinite(age) || age < 0 || age > PERSISTENCE_TTL;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isQueueOwner(value: unknown): value is QueueOwner {
  return (
    isRecord(value) &&
    typeof value.owner_id === 'string' &&
    value.owner_id.length > 0 &&
    typeof value.lease_until === 'number' &&
    Number.isFinite(value.lease_until)
  );
}

function readEnvelopeLease(stored: string | null): number {
  if (!stored) return 0;
  try {
    const parsed: unknown = JSON.parse(stored);
    return isRecord(parsed) &&
      typeof parsed.lease_until === 'number' &&
      Number.isFinite(parsed.lease_until)
      ? parsed.lease_until
      : 0;
  } catch {
    return 0;
  }
}

function readLease(stored: string | null): number {
  if (stored === null) return 0;
  const value = Number(stored);
  return Number.isFinite(value) ? value : 0;
}

/** 拒绝异常遥远的未来租约，避免损坏数据永久阻塞离线队列接管。 */
function normalizeLease(value: unknown, now: number): number {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= now + LEASE_DURATION + LEASE_REFRESH_INTERVAL
    ? value
    : 0;
}

/** 按 event_id 去重并保留最后出现的版本，时间复杂度 O(n)。 */
function dedupeEvents(events: readonly ReportEvent[]): ReportEvent[] {
  const seen = new Set<string>();
  const result: ReportEvent[] = [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || seen.has(event.event_id)) continue;
    seen.add(event.event_id);
    result.push(event);
  }
  return result.reverse();
}
