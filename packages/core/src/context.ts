import { generateId } from '@jasw/tracker-sdk-utils';
import { getStorage, safeRead, safeWrite } from './storage';
import type { StorageLike } from './types';

const DEVICE_KEY = '_tracker_device_id';
const SESSION_KEY_PREFIX = '_tracker_session_id_';
const SESSION_TIME_KEY_PREFIX = '_tracker_session_last_seen_';
const SESSION_TIMEOUT = 30 * 60 * 1000;
const MAX_CONTEXT_ID_LENGTH = 128;

/** 由 ContextManager 提供给事件信封的设备与会话标识。 */
export interface TrackingContext {
  readonly device_id: string;
  readonly session_id: string;
}

/**
 * 按 namespace 缓存的上下文管理器。
 *
 * `appId` 作为 namespace：同一应用的多个 Tracker 实例共享 device/session ID，不同应用
 * 使用独立的 session 存储键。存储不可用时由 getStorage 提供内存实现。
 * 时间复杂度：每次获取上下文 O(1)。
 */
export class ContextManager {
  private static readonly instances = new Map<string, ContextManager>();
  private readonly localStorage: StorageLike;
  private readonly sessionStorage: StorageLike;
  private readonly sessionKey: string;
  private readonly sessionTimeKey: string;
  private deviceId: string;
  private sessionId = '';
  private lastSeen = 0;

  /**
   * 获取指定 app namespace 的共享管理器。
   * 同一页面中的多个 Tracker 会复用标识，但不同 appId 使用独立 session 键。
   */
  static getInstance(namespace: string): ContextManager {
    const normalized = namespace || 'default';
    const existing = ContextManager.instances.get(normalized);
    if (existing) {
      return existing;
    }
    const manager = new ContextManager(normalized);
    ContextManager.instances.set(normalized, manager);
    return manager;
  }

  /**
   * 创建管理器；存储参数主要用于测试或宿主自行提供存储实现的场景。
   */
  constructor(namespace: string, localStorage?: StorageLike, sessionStorage?: StorageLike) {
    this.localStorage = localStorage ?? getStorage('local');
    this.sessionStorage = sessionStorage ?? getStorage('session');
    this.sessionKey = `${SESSION_KEY_PREFIX}${namespace}`;
    this.sessionTimeKey = `${SESSION_TIME_KEY_PREFIX}${namespace}`;
    this.deviceId = this.readDeviceId();
    this.sessionId = this.resolveSession(Date.now());
  }

  /** 读取当前上下文，必要时按 30 分钟无活动规则轮换 session_id。 */
  getContext(now = Date.now()): TrackingContext {
    this.sessionId = this.resolveSession(normalizeNow(now));
    return {
      device_id: this.deviceId,
      session_id: this.sessionId,
    };
  }

  /** 更新当前 session 的最后活动时间；Tracker 在事件成功入队后调用。 */
  touch(now = Date.now()): void {
    const current = normalizeNow(now);
    this.lastSeen = current;
    safeWrite(this.sessionStorage, this.sessionTimeKey, String(current));
  }

  private readDeviceId(): string {
    const stored = safeRead(this.localStorage, DEVICE_KEY);
    const normalized = normalizeStoredId(stored);
    if (normalized) {
      return normalized;
    }
    const generated = generateId(12);
    safeWrite(this.localStorage, DEVICE_KEY, generated);
    return generated;
  }

  private resolveSession(now: number): string {
    // 优先同步 sessionStorage；存储临时不可用时复用内存状态，避免每条事件都换 ID。
    const storedId = safeRead(this.sessionStorage, this.sessionKey);
    const normalizedId = normalizeStoredId(storedId);
    const storedTime = Number(safeRead(this.sessionStorage, this.sessionTimeKey));
    if (normalizedId && isActiveSession(now, storedTime)) {
      this.lastSeen = storedTime;
      return normalizedId;
    }

    if (normalizeStoredId(this.sessionId) && isActiveSession(now, this.lastSeen)) {
      safeWrite(this.sessionStorage, this.sessionKey, this.sessionId);
      safeWrite(this.sessionStorage, this.sessionTimeKey, String(this.lastSeen));
      return this.sessionId;
    }

    // 时间回拨时主动轮换，防止未来时间戳把一个 session 无限延长。
    const generated = generateId(12);
    this.lastSeen = now;
    safeWrite(this.sessionStorage, this.sessionKey, generated);
    safeWrite(this.sessionStorage, this.sessionTimeKey, String(now));
    return generated;
  }
}

function isActiveSession(now: number, lastSeen: number): boolean {
  if (!Number.isFinite(lastSeen)) return false;
  const elapsed = now - lastSeen;
  return elapsed >= 0 && elapsed <= SESSION_TIMEOUT;
}

function normalizeNow(now: number): number {
  return Number.isFinite(now) ? now : Date.now();
}

/** 只接受 SDK 可生成的安全标识，避免损坏缓存让所有事件永久无法入队。 */
function normalizeStoredId(value: string | null): string | null {
  const normalized = value ?? '';
  return normalized.length > 0 &&
    normalized.length <= MAX_CONTEXT_ID_LENGTH &&
    /^[A-Za-z0-9_-]+$/.test(normalized)
    ? normalized
    : null;
}
