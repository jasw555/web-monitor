import { err, ok, toTrackerError, type TrackerError } from './errors';
import type { FlushResult, ReportEvent, Result, StorageLike } from './types';
import { safeRead, safeRemove, safeWrite } from './storage';

const BATCH_SIZE = 10;
const MAX_QUEUE_SIZE = 1000;
const QUEUE_KEY_PREFIX = '_tracker_queue_';

/** QueueManager 的传输与持久化依赖，由 Tracker 在初始化时注入。 */
export interface QueueManagerOptions {
  readonly appId: string;
  readonly persist: boolean;
  readonly storage: StorageLike;
  readonly sendBatch: (
    events: readonly ReportEvent[],
    signal: AbortSignal,
  ) => Promise<Result<void, TrackerError>>;
}

/**
 * 管理事件队列、空闲调度、批量发送和可选离线持久化。
 *
 * 新事件先进入内存数组，再由 requestIdleCallback 触发最多 10 条的批量发送；发送失败
 * 的事件留在队列中等待下一次 flush。`_flushPromise` 保证同一时间只有一轮刷新，
 * `generation` 用来忽略 clear 后仍在返回的旧请求结果。
 * 时间复杂度：入队 O(1) 摊销；每次 flush O(n)，n 为待发送事件数量。
 */
export class QueueManager {
  private readonly appId: string;
  private readonly persist: boolean;
  private readonly storage: StorageLike;
  private readonly sendBatch: QueueManagerOptions['sendBatch'];
  private queue: ReportEvent[];
  private preservedQueue: ReportEvent[] = [];
  private _flushPromise: Promise<FlushResult> | null = null;
  private _isFlushing = false;
  private _currentController: AbortController | null = null;
  private idleHandle: number | ReturnType<typeof setTimeout> | null = null;
  private idleScheduler: 'idle' | 'timeout' | null = null;
  private generation = 0;
  private _isClosed = false;

  /** 恢复离线事件并准备下一次空闲发送。构造函数本身不会发起网络请求。 */
  constructor(options: QueueManagerOptions) {
    this.appId = options.appId;
    this.persist = options.persist;
    this.storage = options.storage;
    this.sendBatch = options.sendBatch;
    this.queue = this.restoreQueue();
    if (this.queue.length > 0) {
      // 恢复离线事件属于初始化路径；宿主的 idle API 异常时仍应退回普通定时器，
      // 不能因为一批旧数据让 Tracker 无法启动。
      this.scheduleUpload(true);
    }
  }

  /** 将事件加入队列；队列达到上限时返回 `QUEUE_FULL`，不会覆盖旧事件。 */
  add(event: ReportEvent): Result<void, TrackerError> {
    if (this._isClosed) {
      return err(toTrackerError('SDK_CLOSED', '队列管理器已关闭'));
    }
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      return err(toTrackerError('QUEUE_FULL', '事件队列已达到上限'));
    }
    this.queue.push(event);
    this.persistQueue();
    this.scheduleUpload();
    return ok(undefined);
  }

  /**
   * 立即发送全部待处理事件；并发调用复用当前 Promise，超时和取消都通过结果返回。
   * 每轮按 10 条切片，CPU 复杂度为 O(n)，n 为本轮待发送事件数。
   */
  flush(timeout = 5000, externalSignal?: AbortSignal): Promise<FlushResult> {
    if (this._flushPromise) {
      return this._flushPromise;
    }
    try {
      if (externalSignal?.aborted) {
        return Promise.resolve({
          success: false,
          sent: 0,
          error: toTrackerError('ABORTED', '上报请求已取消'),
        });
      }
    } catch {
      return Promise.resolve({
        success: false,
        sent: 0,
        error: toTrackerError('ABORTED', '上报请求取消状态读取失败'),
      });
    }
    if (this.queue.length === 0) {
      return Promise.resolve({ success: true, sent: 0 });
    }

    this.cancelScheduledUpload();
    this._currentController?.abort();
    const controller = new AbortController();
    this._currentController = controller;
    const state = { sent: 0 };
    const generation = this.generation;
    const timeoutMs = Number.isFinite(timeout) ? Math.max(0, timeout) : 5000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let externalAbortListener: (() => void) | undefined;

    const uploadTask = this.uploadAll(controller.signal, state, generation);
    const timeoutTask = new Promise<FlushResult>((resolve) => {
      const resolveAbort = (code: 'TIMEOUT' | 'ABORTED', message: string): void => {
        controller.abort();
        resolve({
          success: false,
          sent: state.sent,
          error: toTrackerError(code, message),
        });
      };
      timer = setTimeout(() => resolveAbort('TIMEOUT', '上报请求超时'), timeoutMs);
      if (externalSignal) {
        try {
          if (externalSignal.aborted) {
            resolveAbort('ABORTED', '上报请求已取消');
          } else {
            externalAbortListener = () => resolveAbort('ABORTED', '上报请求已取消');
            externalSignal.addEventListener('abort', externalAbortListener, { once: true });
          }
        } catch {
          resolveAbort('ABORTED', '上报请求取消监听失败');
        }
      }
    });

    const resultPromise = Promise.race([uploadTask, timeoutTask]).catch((cause: unknown) => ({
      success: false,
      sent: state.sent,
      error: toTrackerError('NETWORK_ERROR', '队列刷新失败', cause),
    }));

    // 先返回超时/取消结果，但要等底层任务结束后再释放 flush 锁，避免同一批事件并发发送。
    this._flushPromise = resultPromise;
    this._isFlushing = true;
    void resultPromise.finally(() => {
      if (timer !== undefined) {
        try {
          clearTimeout(timer);
        } catch {
          // 清理定时器失败不影响已经返回的刷新结果。
        }
      }
      if (externalAbortListener) {
        try {
          externalSignal?.removeEventListener('abort', externalAbortListener);
        } catch {
          // 监听器清理失败不影响已经交付给调用方的结果。
        }
      }
    });
    void uploadTask
      .catch(() => undefined)
      .finally(() => {
        if (this._currentController === controller) this._currentController = null;
        if (this._flushPromise === resultPromise) {
          this._flushPromise = null;
          this._isFlushing = false;
          // clear() 期间可能有新事件进入队列，旧请求结束后重新安排空闲上报。
          if (!this._isClosed && generation !== this.generation && this.queue.length > 0) {
            try {
              this.scheduleUpload();
            } catch {
              // 调度 API 异常时改用普通定时器；若连定时器也不可用，队列仍可手动 flush。
              try {
                this.scheduleFallbackUpload();
              } catch {
                // 保留队列，避免清理回调产生未处理 rejection。
              }
            }
          }
        }
      });

    return resultPromise;
  }

  /** 清空内存队列并取消当前请求；`persist=true` 时保留 localStorage 离线缓存。 */
  clear(persist = false): void {
    this.generation += 1;
    this._currentController?.abort();
    this._currentController = null;
    this.cancelScheduledUpload();
    if (persist && this.persist) {
      // 把旧缓存暂存起来，避免新事件写回时覆盖尚未发送的旧事件。
      this.preservedQueue = this.restoreQueue();
    } else {
      this.preservedQueue = [];
    }
    this.queue = [];
    if (!persist) {
      safeRemove(this.storage, this.storageKey());
    }
  }

  /** 停止接收新事件并释放调度资源，同时保留可恢复的离线缓存。 */
  dispose(): void {
    this._isClosed = true;
    // 关闭实例不主动删除离线缓存；需要彻底清除时由调用方调用 clear(false)。
    this.clear(true);
  }

  private async uploadAll(
    signal: AbortSignal,
    state: { sent: number },
    generation: number,
  ): Promise<FlushResult> {
    while (this.queue.length > 0) {
      if (signal.aborted || generation !== this.generation) {
        return {
          success: false,
          sent: state.sent,
          error: toTrackerError('ABORTED', '上报请求已取消'),
        };
      }
      const batch = this.queue.slice(0, BATCH_SIZE);
      const result = await this.sendBatch(batch, signal);
      if (signal.aborted || generation !== this.generation) {
        return {
          success: false,
          sent: state.sent,
          error: toTrackerError('ABORTED', '上报请求已取消'),
        };
      }
      if (!result.ok) {
        return { success: false, sent: state.sent, error: result.error };
      }
      this.queue.splice(0, batch.length);
      state.sent += batch.length;
      this.persistQueue();
    }
    return { success: true, sent: state.sent };
  }

  private scheduleUpload(fallbackOnError = false): void {
    if (this.idleHandle !== null || this._isFlushing) {
      return;
    }
    const idle = (
      globalThis as typeof globalThis & {
        requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
      }
    ).requestIdleCallback;
    if (typeof idle === 'function') {
      let callbackCalled = false;
      let handle: number;
      try {
        handle = idle(
          () => {
            callbackCalled = true;
            this.idleHandle = null;
            this.idleScheduler = null;
            void this.flush();
          },
          { timeout: 1000 },
        );
      } catch (cause: unknown) {
        if (fallbackOnError) {
          this.scheduleFallbackUpload();
          return;
        }
        throw cause;
      }
      // 部分宿主会同步执行 callback；不能把已经触发的句柄再存回来。
      if (!callbackCalled && typeof handle === 'number') {
        this.idleHandle = handle;
        this.idleScheduler = 'idle';
      }
      if (this.idleHandle !== null || callbackCalled) {
        return;
      }
    }
    this.scheduleFallbackUpload();
  }

  private scheduleFallbackUpload(): void {
    if (this.idleHandle !== null || this._isFlushing) {
      return;
    }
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
      globalThis as typeof globalThis & {
        cancelIdleCallback?: (handle: number) => void;
      }
    ).cancelIdleCallback;
    if (scheduler === 'idle') {
      if (typeof handle === 'number' && typeof cancelIdle === 'function') {
        cancelIdle(handle);
      }
      return;
    }
    // 未知调度类型按普通定时器处理，兼容旧实例或非标准宿主。
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }

  private storageKey(): string {
    return `${QUEUE_KEY_PREFIX}${this.appId}`;
  }

  private restoreQueue(): ReportEvent[] {
    if (!this.persist) return [];
    const stored = safeRead(this.storage, this.storageKey());
    if (!stored) return [];
    try {
      const parsed: unknown = JSON.parse(stored);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((item): item is ReportEvent => isPersistedEvent(item, this.appId))
        .slice(0, MAX_QUEUE_SIZE);
    } catch {
      return [];
    }
  }

  private persistQueue(): void {
    if (!this.persist) return;
    try {
      const persisted = [...this.preservedQueue, ...this.queue].slice(0, MAX_QUEUE_SIZE);
      safeWrite(this.storage, this.storageKey(), JSON.stringify(persisted));
    } catch {
      // 序列化失败时保留内存队列，下一次 flush 仍可重试。
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPersistedEvent(value: unknown, appId: string): value is ReportEvent {
  if (!isRecord(value)) return false;
  return (
    typeof value.event_id === 'string' &&
    value.event_id.length > 0 &&
    value.app_id === appId &&
    typeof value.event_type === 'string' &&
    value.event_type.length > 0 &&
    typeof value.timestamp === 'number' &&
    Number.isFinite(value.timestamp) &&
    typeof value.device_id === 'string' &&
    typeof value.session_id === 'string' &&
    typeof value.page_url === 'string' &&
    typeof value.sdk_version === 'string' &&
    isOptionalString(value.page_title) &&
    isOptionalString(value.os) &&
    isOptionalString(value.browser) &&
    isOptionalString(value.screen_resolution) &&
    isOptionalString(value.viewport) &&
    isRecord(value.tags) &&
    isRecord(value.extra) &&
    isRecord(value.payload)
  );
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}
