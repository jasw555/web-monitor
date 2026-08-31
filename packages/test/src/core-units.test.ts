import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ContextManager } from '../../core/src/context';
import { detectEnv, getPageTitle, getPageUrl } from '../../core/src/environment';
import { err, isAbortError, ok, toTrackerError } from '../../core/src/errors';
import {
  jsonByteLength,
  MAX_EVENT_BYTES,
  MAX_JSON_DEPTH,
  snapshotJsonObject,
  snapshotReportEvent,
  stringByteLength,
} from '../../core/src/json';
import { QueueManager } from '../../core/src/queue';
import { getStorage, safeRead, safeRemove, safeWrite } from '../../core/src/storage';
import { sendBatch } from '../../core/src/transport';
import type { ReportEvent, Result, StorageLike } from '../../core/src/types';
import type { TrackerError } from '../../core/src/errors';
import { filterUrl } from '../../utils/src/filterUrl';
import { generateId, generateUUID } from '../../utils/src/id';
import { throttle } from '../../utils/src/throttle';

function memoryStorage(initial: Record<string, string> = {}): StorageLike {
  const values = new Map(Object.entries(initial));
  return {
    get length() {
      return values.size;
    },
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
}

function storageKeys(storage: StorageLike): string[] {
  const keys: string[] = [];
  for (let index = 0; index < (storage.length ?? 0); index += 1) {
    const key = storage.key?.(index);
    if (key) keys.push(key);
  }
  return keys;
}

function restoreGlobalProperty(key: string, descriptor?: PropertyDescriptor): void {
  if (descriptor) Object.defineProperty(globalThis, key, descriptor);
  else Reflect.deleteProperty(globalThis, key);
}

function restoreObjectProperty(
  target: object,
  key: PropertyKey,
  descriptor?: PropertyDescriptor,
): void {
  if (descriptor) Object.defineProperty(target, key, descriptor);
  else Reflect.deleteProperty(target, key);
}

function ownerQueuePrefix(appId: string): string {
  return `_tracker_queue_v2_${appId.length}:${appId}:`;
}

function ownerQueueKey(appId: string, ownerId: string): string {
  return `${ownerQueuePrefix(appId)}${ownerId}`;
}

function ownerManifestKey(appId: string): string {
  return `_tracker_queue_manifest_v2_${appId.length}:${appId}`;
}

function ownerLeaseKey(appId: string, ownerId: string): string {
  return `_tracker_queue_lease_v2_${appId.length}:${appId}:${ownerId}`;
}

function ownerClaimKey(appId: string, ownerId: string): string {
  return `_tracker_queue_claim_v2_${appId.length}:${appId}:${ownerId}`;
}

function event(index: number): ReportEvent {
  return {
    event_id: `event-${index}`,
    app_id: 'unit-app',
    event_type: 'unit',
    timestamp: index,
    device_id: 'device',
    session_id: 'session',
    page_url: 'https://example.test/',
    sdk_version: '0.1.0',
    tags: {},
    extra: {},
    payload: { index },
  };
}

function queueEvent(appId: string, index: number): ReportEvent {
  return { ...event(index), app_id: appId };
}

describe('environment and context boundaries', () => {
  const originalScreen = Object.getOwnPropertyDescriptor(window, 'screen');
  const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');

  afterEach(() => {
    vi.unstubAllGlobals();
    restoreObjectProperty(window, 'screen', originalScreen);
    restoreObjectProperty(navigator, 'userAgent', originalUserAgent);
  });

  it('detectEnv 解析常见 UA、屏幕与 viewport，并读取标题/URL', () => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Safari/605.1.15',
    });
    Object.defineProperty(window, 'screen', {
      configurable: true,
      value: { width: 1440, height: 900 },
    });
    document.title = 'Tracker';
    window.history.replaceState({}, '', '/dashboard?password=secret&ok=1');
    const result = detectEnv();
    expect(result).toMatchObject({
      os: 'macOS',
      browser: 'Safari',
      screen_resolution: '1440x900',
    });
    expect(result.viewport).toMatch(/^\d+x\d+$/);
    expect(getPageTitle()).toBe('Tracker');
    expect(getPageUrl()).toContain('password=%5BREDACTED%5D');
  });

  it('detectEnv 在非浏览器环境返回空对象', () => {
    vi.stubGlobal('window', undefined);
    vi.stubGlobal('navigator', undefined);
    expect(detectEnv()).toEqual({});
  });

  it('detectEnv 覆盖 Windows、Android、iOS、Linux、Edge、Firefox 与 IE', () => {
    const userAgents = [
      ['Mozilla/5.0 (Windows Phone 10.0) Edge/15.15063', 'Windows Phone', 'Edge'],
      ['Mozilla/5.0 Windows NT 10.0 Chrome/120.0 Edg/120.0', 'Windows', 'Edge'],
      ['Mozilla/5.0 (Linux; Android 13) Chrome/120.0', 'Android', 'Chrome'],
      ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Safari/605.1', 'iOS', 'Safari'],
      ['Mozilla/5.0 X11; Linux x86_64 Firefox/120.0', 'Linux', 'Firefox'],
      ['Mozilla/5.0 Windows NT 6.1 Trident/7.0; rv:11.0', 'Windows', 'IE'],
    ] as const;
    for (const [userAgent, os, browser] of userAgents) {
      Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
      expect(detectEnv()).toMatchObject({ os, browser });
    }
    Object.defineProperty(window, 'screen', { configurable: true, value: undefined });
    vi.stubGlobal('document', undefined);
    const noDocument = detectEnv();
    expect(noDocument.screen_resolution).toBeUndefined();
    expect(noDocument.viewport).toBeUndefined();
    expect(getPageTitle()).toBeUndefined();
  });

  it('非字符串 UA、缺失 location 和异常 session 时间使用安全回退', () => {
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: 42 });
    Object.defineProperty(window, 'screen', {
      configurable: true,
      value: { width: 1024, height: 768 },
    });
    expect(detectEnv()).toEqual({
      screen_resolution: expect.stringMatching(/^\d+x\d+$/),
      viewport: expect.stringMatching(/^\d+x\d+$/),
    });
    vi.stubGlobal('location', undefined);
    expect(getPageUrl()).toBe('');

    const namespace = 'invalid-session-time';
    const session = memoryStorage({
      [`_tracker_session_id_${namespace}`]: 'cached-session',
      [`_tracker_session_last_seen_${namespace}`]: 'not-a-number',
    });
    const manager = new ContextManager(namespace, memoryStorage(), session);
    const context = manager.getContext(Number.NaN);
    expect(context.session_id).toMatch(/^[A-Za-z0-9]{12}$/);
  });

  it('detectEnv 对未知 UA 和异常屏幕尺寸使用安全默认值', () => {
    Object.defineProperty(navigator, 'userAgent', {
      configurable: true,
      value: 'UnknownBrowser/1.0',
    });
    Object.defineProperty(window, 'screen', {
      configurable: true,
      value: { width: Number.NaN, height: Number.NaN },
    });
    expect(detectEnv()).toEqual({ viewport: expect.stringMatching(/^\d+x\d+$/) });
  });

  it('浏览器能力 getter 抛错时仍返回安全默认值', () => {
    vi.stubGlobal('window', {
      get screen(): never {
        throw new Error('screen');
      },
    });
    vi.stubGlobal('navigator', {
      get userAgent(): never {
        throw new Error('ua');
      },
    });
    vi.stubGlobal('document', {
      get documentElement(): never {
        throw new Error('document');
      },
      get title(): never {
        throw new Error('title');
      },
    });
    vi.stubGlobal('location', {
      get href(): never {
        throw new Error('location');
      },
    });
    expect(detectEnv()).toEqual({});
    expect(getPageUrl()).toBe('');
    expect(getPageTitle()).toBeUndefined();
  });

  it('ContextManager 复用实例、刷新过期 session 并处理存储异常', () => {
    const local = memoryStorage({ _tracker_device_id: 'persisted-device' });
    const session = memoryStorage();
    const first = new ContextManager('unit-context', local, session);
    const initial = first.getContext(1_000);
    expect(initial.device_id).toBe('persisted-device');
    first.touch(2_000);
    expect(first.getContext(2_001).session_id).toBe(initial.session_id);
    const expired = first.getContext(2_000 + 30 * 60 * 1000 + 1);
    expect(expired.session_id).not.toBe(initial.session_id);
    expect(ContextManager.getInstance('unit-singleton')).toBe(
      ContextManager.getInstance('unit-singleton'),
    );
    expect(ContextManager.getInstance('')).toBe(ContextManager.getInstance('default'));

    const throwing: StorageLike = {
      getItem: () => {
        throw new Error('read');
      },
      setItem: () => {
        throw new Error('write');
      },
      removeItem: () => {
        throw new Error('remove');
      },
    };
    const fallback = new ContextManager('unit-throwing', throwing, throwing).getContext();
    expect(fallback.device_id).toHaveLength(12);
    expect(fallback.session_id).toHaveLength(12);
  });

  it('ContextManager 会修复空白、超长或含控制字符的缓存 ID', () => {
    const invalidIds = ['   ', 'x'.repeat(129), 'bad\u0000id'];
    invalidIds.forEach((invalidId, index) => {
      const namespace = `invalid-context-${index}`;
      const now = Date.now();
      const local = memoryStorage({ _tracker_device_id: invalidId });
      const session = memoryStorage({
        [`_tracker_session_id_${namespace}`]: invalidId,
        [`_tracker_session_last_seen_${namespace}`]: String(now),
      });
      const context = new ContextManager(namespace, local, session).getContext(now);

      expect(context.device_id).toMatch(/^[A-Za-z0-9]{12}$/);
      expect(context.session_id).toMatch(/^[A-Za-z0-9]{12}$/);
      expect(local.getItem('_tracker_device_id')).toBe(context.device_id);
      expect(session.getItem(`_tracker_session_id_${namespace}`)).toBe(context.session_id);
    });
  });
});

describe('errors and storage helpers', () => {
  it('构造并识别类型化错误', () => {
    const original = toTrackerError('NETWORK_ERROR', 'network');
    expect(toTrackerError('NETWORK_ERROR', 'other', original)).toBe(original);
    expect(toTrackerError('TIMEOUT', 'timeout', original)).not.toBe(original);
    expect(isAbortError({ name: 'AbortError' })).toBe(true);
    expect(isAbortError(new Error('x'))).toBe(false);
    expect(isAbortError(null)).toBe(false);
  });

  it('安全存储 helper 捕获读写删除异常并检测浏览器存储', () => {
    const storage = memoryStorage();
    expect(safeWrite(storage, 'key', 'value')).toBe(true);
    expect(safeRead(storage, 'key')).toBe('value');
    safeRemove(storage, 'key');
    expect(safeRead(storage, 'key')).toBeNull();
    const throwing: StorageLike = {
      getItem: () => {
        throw new Error('read');
      },
      setItem: () => {
        throw new Error('write');
      },
      removeItem: () => {
        throw new Error('remove');
      },
    };
    expect(safeRead(throwing, 'key')).toBeNull();
    expect(safeWrite(throwing, 'key', 'value')).toBe(false);
    expect(() => safeRemove(throwing, 'key')).not.toThrow();
    expect(getStorage('local')).toBeDefined();
    expect(getStorage('session')).toBeDefined();
  });

  it('存储 getter 抛错时 getStorage 使用内存 fallback', () => {
    vi.stubGlobal('localStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
    });
    vi.stubGlobal('sessionStorage', undefined);
    const local = getStorage('local');
    expect(safeWrite(local, 'fallback', 'yes')).toBe(true);
    expect(safeRead(local, 'fallback')).toBe('yes');
  });

  it('存储缺失时为 local/session 分别提供可用 fallback', () => {
    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('sessionStorage', undefined);
    const local = getStorage('local');
    const session = getStorage('session');
    expect(safeWrite(local, 'local-key', '1')).toBe(true);
    expect(safeWrite(session, 'session-key', '2')).toBe(true);
    expect(safeRead(local, 'local-key')).toBe('1');
    expect(safeRead(session, 'session-key')).toBe('2');
    safeRemove(local, 'local-key');
    expect(safeRead(local, 'local-key')).toBeNull();
  });

  it('存储探针键即使与业务键碰撞也会恢复原值', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(123);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.25);
    const probeKey = '__jasw_tracker_probe_123_9__';
    const storage = memoryStorage({ [probeKey]: 'business-value' });
    vi.stubGlobal('localStorage', storage);

    expect(getStorage('local')).toBe(storage);
    expect(storage.getItem(probeKey)).toBe('business-value');

    now.mockRestore();
    random.mockRestore();
    vi.unstubAllGlobals();
  });
});

describe('JSON 事件边界', () => {
  it('深复制数组和无原型对象，并准确计算 UTF-8 字节数', () => {
    const dictionary = Object.create(null) as Record<string, unknown>;
    dictionary.list = [1, '中文', { active: true }];

    const snapshot = snapshotJsonObject(dictionary);
    expect(snapshot.ok).toBe(true);
    if (snapshot.ok) {
      expect(snapshot.value).toEqual({ list: [1, '中文', { active: true }] });
      (dictionary.list as unknown[]).push('later');
      expect(snapshot.value.list).toHaveLength(3);
    }
    expect(jsonByteLength('中文')).toBe(8);
    expect(stringByteLength('¢')).toBe(2);
    expect(stringByteLength('😀')).toBe(4);
    expect(stringByteLength('\ud800A')).toBe(4);
    expect(stringByteLength('\udc00')).toBe(3);
    expect(jsonByteLength(undefined)).toBe(Number.POSITIVE_INFINITY);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(jsonByteLength(circular)).toBe(Number.POSITIVE_INFINITY);
  });

  it('拒绝过深、非有限数字、特殊对象、危险键和异常 getter', () => {
    const deeplyNested: Record<string, unknown> = {};
    let cursor = deeplyNested;
    for (let depth = 0; depth <= MAX_JSON_DEPTH; depth += 1) {
      const child: Record<string, unknown> = {};
      cursor.child = child;
      cursor = child;
    }

    const unsafe = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(unsafe, '__proto__', { enumerable: true, value: { polluted: true } });
    const getterFailure = Object.defineProperty({}, 'value', {
      enumerable: true,
      get(): never {
        throw new Error('getter denied');
      },
    });
    const cases: readonly unknown[] = [
      deeplyNested,
      { value: Number.NaN },
      { value: Number.POSITIVE_INFINITY },
      { value: new Date() },
      { value: 1n },
      unsafe,
      getterFailure,
    ];

    for (const value of cases) {
      const result = snapshotJsonObject(value);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('INVALID_EVENT');
    }
    const nonErrorFailure = new Proxy(
      {},
      {
        ownKeys(): never {
          throw 'non-error failure';
        },
      },
    );
    const nonErrorResult = snapshotJsonObject(nonErrorFailure);
    expect(nonErrorResult.ok).toBe(false);
    if (!nonErrorResult.ok) expect(nonErrorResult.error.message).toContain('有效 JSON');
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it('完整校验事件协议、未知字段和单事件字节上限', () => {
    const valid = {
      ...event(1),
      page_title: 'Home',
      os: 'Windows',
      browser: 'Chrome',
      screen_resolution: '1920x1080',
      viewport: '1280x720',
    };
    expect(snapshotReportEvent(valid).ok).toBe(true);

    const invalidEvents: readonly unknown[] = [
      { ...valid, unknown_field: true },
      { ...valid, event_id: '   ' },
      { ...valid, page_url: 42 },
      { ...valid, browser: 42 },
      { ...valid, timestamp: Number.NaN },
      { ...valid, tags: [] },
      { ...valid, payload: { data: 'x'.repeat(MAX_EVENT_BYTES) } },
    ];
    for (const candidate of invalidEvents) {
      const result = snapshotReportEvent(candidate);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.code).toBe('INVALID_EVENT');
    }

    const proxy = new Proxy(
      {},
      {
        getPrototypeOf(): never {
          throw new Error('prototype denied');
        },
      },
    );
    expect(snapshotReportEvent(proxy).ok).toBe(false);
  });
});

describe('QueueManager', () => {
  beforeEach(() => {
    vi.stubGlobal('requestIdleCallback', undefined);
    vi.stubGlobal('cancelIdleCallback', undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('按 10 条批次发送，并在持久化队列恢复后清理缓存', async () => {
    const storage = memoryStorage();
    const batches: number[] = [];
    const send = vi.fn(async (items: readonly ReportEvent[]) => {
      batches.push(items.length);
      return ok(undefined);
    });
    const queue = new QueueManager({
      appId: 'queue-app',
      persist: true,
      storage,
      sendBatch: send,
    });
    for (let index = 0; index < 21; index += 1) {
      queue.add({ ...event(index), app_id: 'queue-app' });
    }
    const result = await queue.flush();
    expect(result).toEqual({ success: true, sent: 21 });
    expect(batches).toEqual([10, 10, 1]);

    queue.add({ ...event(99), app_id: 'queue-app' });
    queue.clear(true);
    queue.add({ ...event(100), app_id: 'queue-app' });
    queue.dispose();
    const restored = new QueueManager({
      appId: 'queue-app',
      persist: true,
      storage,
      sendBatch: async () => ok(undefined),
    });
    expect((await restored.flush()).sent).toBe(2);
    restored.clear(false);
    const empty = new QueueManager({
      appId: 'queue-app',
      persist: true,
      storage,
      sendBatch: async () => ok(undefined),
    });
    expect((await empty.flush()).sent).toBe(0);

    const malformed = new QueueManager({
      appId: 'malformed-app',
      persist: true,
      storage: memoryStorage({ '_tracker_queue_malformed-app': '{bad-json' }),
      sendBatch: async () => ok(undefined),
    });
    expect((await malformed.flush()).sent).toBe(0);

    const nonArray = new QueueManager({
      appId: 'non-array',
      persist: true,
      storage: memoryStorage({ '_tracker_queue_non-array': '{}' }),
      sendBatch: async () => ok(undefined),
    });
    expect((await nonArray.flush()).sent).toBe(0);
  });

  it('timeout 和外部 AbortSignal 返回当前成功数量且不 reject', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const pending: Promise<Result<void, TrackerError>> = new Promise(() => undefined);
    const queue = new QueueManager({
      appId: 'timeout-app',
      persist: false,
      storage: memoryStorage(),
      sendBatch: async () => {
        calls += 1;
        return calls === 1 ? ok(undefined) : pending;
      },
    });
    for (let index = 0; index < 11; index += 1) queue.add(queueEvent('timeout-app', index));
    const timeoutPromise = queue.flush(10);
    await vi.advanceTimersByTimeAsync(11);
    const timeout = await timeoutPromise;
    expect(timeout.success).toBe(false);
    expect(timeout.sent).toBe(10);
    expect(timeout.error?.code).toBe('TIMEOUT');

    const abortQueue = new QueueManager({
      appId: 'abort-app',
      persist: false,
      storage: memoryStorage(),
      sendBatch: async () => pending,
    });
    abortQueue.add(queueEvent('abort-app', 1));
    const controller = new AbortController();
    const abortPromise = abortQueue.flush(1000, controller.signal);
    controller.abort();
    const aborted = await abortPromise;
    expect(aborted.error?.code).toBe('ABORTED');
  });

  it('超时立即释放 flush 锁，迟到请求不会删除新事件', async () => {
    vi.useFakeTimers();
    let resolveSend: (() => void) | undefined;
    let calls = 0;
    const send = vi.fn(() => {
      calls += 1;
      if (calls > 1) return Promise.resolve(ok(undefined));
      return new Promise<Result<void, TrackerError>>((resolve) => {
        resolveSend = () => resolve(ok(undefined));
      });
    });
    const queue = new QueueManager({
      appId: 'flush-lock',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });
    queue.add(queueEvent('flush-lock', 1));
    const first = queue.flush(1);
    await vi.advanceTimersByTimeAsync(2);
    const timedOut = await first;
    expect(timedOut.success).toBe(false);
    expect(timedOut.error?.code).toBe('TIMEOUT');

    const second = queue.flush(100);
    expect(second).not.toBe(first);
    await expect(second).resolves.toMatchObject({ success: true, sent: 1 });
    expect(send).toHaveBeenCalledTimes(2);

    resolveSend?.();
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    queue.add(queueEvent('flush-lock', 2));
    await expect(queue.flush(100)).resolves.toMatchObject({ success: true, sent: 1 });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('flush 接收已取消的外部 signal 时不启动网络请求', async () => {
    const send = vi.fn(async () => ok(undefined));
    const queue = new QueueManager({
      appId: 'pre-aborted-flush',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });
    queue.add(queueEvent('pre-aborted-flush', 1));
    const controller = new AbortController();
    controller.abort();
    const result = await queue.flush(100, controller.signal);
    expect(result.error?.code).toBe('ABORTED');
    expect(send).not.toHaveBeenCalled();
  });

  it('flush 对非有限超时使用安全默认值', async () => {
    const queue = new QueueManager({
      appId: 'nan-timeout',
      persist: false,
      storage: memoryStorage(),
      sendBatch: async () => ok(undefined),
    });
    queue.add(queueEvent('nan-timeout', 1));
    expect((await queue.flush(Number.NaN)).success).toBe(true);
  });

  it('外部 signal 清理失败时 flush 仍然保持 resolve 语义', async () => {
    const signal = {
      aborted: false,
      addEventListener: () => undefined,
      removeEventListener: () => {
        throw new Error('remove abort listener');
      },
    } as unknown as AbortSignal;
    const queue = new QueueManager({
      appId: 'abort-cleanup',
      persist: false,
      storage: memoryStorage(),
      sendBatch: async () => ok(undefined),
    });
    queue.add(queueEvent('abort-cleanup', 1));
    await expect(queue.flush(100, signal)).resolves.toMatchObject({ success: true, sent: 1 });
  });

  it('clear 后旧请求完成不会删除新加入的事件', async () => {
    vi.useFakeTimers();
    let resolveSend: (() => void) | undefined;
    let calls = 0;
    const send = vi.fn(() => {
      calls += 1;
      if (calls > 1) return Promise.resolve(ok(undefined));
      return new Promise<Result<void, TrackerError>>((resolve) => {
        resolveSend = () => resolve(ok(undefined));
      });
    });
    const queue = new QueueManager({
      appId: 'clear-race',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });
    queue.add(queueEvent('clear-race', 1));
    const flushing = queue.flush(1000);
    queue.clear();
    queue.add(queueEvent('clear-race', 2));
    const next = await queue.flush(1000);
    expect(next.sent).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
    resolveSend?.();
    await expect(flushing).resolves.toMatchObject({ success: false, sent: 0 });
    queue.add(queueEvent('clear-race', 3));
    expect((await queue.flush(1000)).sent).toBe(1);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('idle callback 与 fallback timer 都能调度，clear 会取消调度', async () => {
    vi.useFakeTimers();
    let idleCallback: (() => void) | undefined;
    vi.stubGlobal('requestIdleCallback', (callback: () => void) => {
      idleCallback = callback;
      return 1;
    });
    const send = vi.fn(async () => ok(undefined));
    const queue = new QueueManager({
      appId: 'idle-app',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });
    queue.add(queueEvent('idle-app', 1));
    idleCallback?.();
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    queue.add(queueEvent('idle-app', 2));
    queue.clear();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledOnce();

    const cancelQueue = new QueueManager({
      appId: 'cancel-idle-app',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });
    cancelQueue.add(queueEvent('cancel-idle-app', 3));
    cancelQueue.clear();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledOnce();
  });

  it('fallback timer 不会误用同名的 cancelIdleCallback', async () => {
    vi.useFakeTimers();
    const cancelIdle = vi.fn();
    vi.stubGlobal('requestIdleCallback', undefined);
    vi.stubGlobal('cancelIdleCallback', cancelIdle);
    const send = vi.fn(async () => ok(undefined));
    const queue = new QueueManager({
      appId: 'timer-cancel-app',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });

    queue.add(queueEvent('timer-cancel-app', 1));
    queue.clear();
    await vi.advanceTimersByTimeAsync(1);

    expect(cancelIdle).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('队列关闭后拒绝新事件，并在达到上限时返回 QUEUE_FULL', () => {
    const queue = new QueueManager({
      appId: 'closed-queue',
      persist: false,
      storage: memoryStorage(),
      sendBatch: async () => ok(undefined),
    });
    queue.dispose();
    expect(queue.add(queueEvent('closed-queue', 0)).ok).toBe(false);

    const full = new QueueManager({
      appId: 'full-queue',
      persist: false,
      storage: memoryStorage(),
      sendBatch: async () => ok(undefined),
    });
    for (let index = 0; index < 1000; index += 1) {
      expect(full.add(queueEvent('full-queue', index)).ok).toBe(true);
    }
    expect(full.add(queueEvent('full-queue', 1000)).ok).toBe(false);
    full.clear();
  });

  it('批次同时受条数和字节限制，超大事件不会堵住正常事件', async () => {
    const batchSizes: number[] = [];
    const send = vi.fn(async (items: readonly ReportEvent[]) => {
      batchSizes.push(items.length);
      return ok(undefined);
    });
    const queue = new QueueManager({
      appId: 'byte-limited',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });
    const mediumPayload = { data: 'x'.repeat(31 * 1024) };

    expect(queue.add({ ...queueEvent('byte-limited', 1), payload: mediumPayload }).ok).toBe(true);
    expect(queue.add({ ...queueEvent('byte-limited', 2), payload: mediumPayload }).ok).toBe(true);
    const oversized = queue.add({
      ...queueEvent('byte-limited', 3),
      payload: { data: 'x'.repeat(49 * 1024) },
    });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.error.code).toBe('INVALID_EVENT');

    await expect(queue.flush()).resolves.toEqual({ success: true, sent: 2 });
    expect(batchSizes).toEqual([1, 1]);
  });

  it('网络失败后按退避时间自动重试，成功后从队列移除', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const send = vi.fn(async () => {
      attempts += 1;
      return attempts === 1 ? err(toTrackerError('NETWORK_ERROR', 'offline')) : ok(undefined);
    });
    const queue = new QueueManager({
      appId: 'retry-app',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });
    queue.add(queueEvent('retry-app', 1));

    const failed = await queue.flush();
    expect(failed.error?.code).toBe('NETWORK_ERROR');
    expect(send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(999);
    expect(send).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledTimes(2);
    await expect(queue.flush()).resolves.toEqual({ success: true, sent: 0 });
    queue.dispose();
  });

  it('相同 owner 前缀也会生成独立实例键，复制标签页不会互相覆盖', () => {
    const storage = memoryStorage();
    const first = new QueueManager({
      appId: 'multi-tab',
      ownerId: 'shared-owner',
      persist: true,
      storage,
      sendBatch: async () => ok(undefined),
    });
    const second = new QueueManager({
      appId: 'multi-tab',
      ownerId: 'shared-owner',
      persist: true,
      storage,
      sendBatch: async () => ok(undefined),
    });
    first.add(queueEvent('multi-tab', 1));
    second.add(queueEvent('multi-tab', 2));

    const queueKeys = storageKeys(storage).filter((key) =>
      key.startsWith(`${ownerQueuePrefix('multi-tab')}shared-owner_`),
    );
    expect(queueKeys).toHaveLength(2);
    const storedQueues = queueKeys.map((key) => storage.getItem(key) ?? '');
    expect(
      storedQueues.some((value) => value.includes('event-1') && !value.includes('event-2')),
    ).toBe(true);
    expect(
      storedQueues.some((value) => value.includes('event-2') && !value.includes('event-1')),
    ).toBe(true);
    first.dispose();
    second.dispose();
  });

  it('插件事务按 event_id 回滚，接管导致队列等长变化时不会遗留新事件', async () => {
    vi.stubGlobal(
      'requestIdleCallback',
      vi.fn(() => 1),
    );
    vi.stubGlobal('cancelIdleCallback', vi.fn());
    const appId = 'checkpoint-claim-race';
    const storage = memoryStorage();
    const sent: string[] = [];
    const queue = new QueueManager({
      appId,
      ownerId: 'source',
      persist: true,
      storage,
      sendBatch: async (items) => {
        sent.push(...items.map((item) => item.event_id));
        return ok(undefined);
      },
    });
    expect(queue.add(queueEvent(appId, 1)).ok).toBe(true);
    const checkpoint = queue.createCheckpoint();
    const sourceKey = storageKeys(storage).find((key) => key.startsWith(ownerQueuePrefix(appId)));
    const sourceOwner = sourceKey?.slice(ownerQueuePrefix(appId).length);
    expect(sourceOwner).toBeDefined();
    if (!sourceOwner) throw new Error('测试前置条件：未创建 owner 队列');
    storage.setItem(
      ownerClaimKey(appId, sourceOwner),
      JSON.stringify({
        version: 1,
        source_owner: sourceOwner,
        claimed_by: 'other-tab',
        claimed_at: Date.now(),
        event_ids: ['event-1'],
      }),
    );

    // add 会先核销已接管的 event-1，再加入事务事件 event-2，此时队列长度仍为 1。
    expect(queue.add(queueEvent(appId, 2)).ok).toBe(true);
    queue.rollbackToCheckpoint(checkpoint);

    await expect(queue.flush()).resolves.toEqual({ success: true, sent: 0 });
    expect(sent).toEqual([]);
    queue.dispose();
  });

  it('冻结 owner 被其他标签页接管后，不会恢复并重复发送旧 event_id', async () => {
    vi.useFakeTimers();
    const nowValue = 1_800_000_000_000;
    vi.setSystemTime(nowValue);
    vi.stubGlobal(
      'requestIdleCallback',
      vi.fn(() => 1),
    );
    vi.stubGlobal('cancelIdleCallback', vi.fn());
    const appId = 'frozen-owner';
    const storage = memoryStorage();
    const firstSent: string[] = [];
    const secondSent: string[] = [];
    const first = new QueueManager({
      appId,
      ownerId: 'first',
      persist: true,
      storage,
      sendBatch: async (items) => {
        firstSent.push(...items.map((item) => item.event_id));
        return ok(undefined);
      },
    });
    expect(first.add(queueEvent(appId, 1)).ok).toBe(true);
    const firstKey = storageKeys(storage).find((key) => key.startsWith(ownerQueuePrefix(appId)));
    const firstOwner = firstKey?.slice(ownerQueuePrefix(appId).length);
    expect(firstOwner).toBeDefined();

    // 只移动系统时间，不执行 first 的 heartbeat，模拟页面在后台被冻结。
    vi.setSystemTime(nowValue + 91_000);
    const second = new QueueManager({
      appId,
      ownerId: 'second',
      persist: true,
      storage,
      sendBatch: async (items) => {
        secondSent.push(...items.map((item) => item.event_id));
        return ok(undefined);
      },
    });
    await expect(second.flush()).resolves.toMatchObject({ success: true, sent: 1 });
    expect(firstOwner ? storage.getItem(ownerClaimKey(appId, firstOwner)) : null).not.toBeNull();

    await expect(first.flush()).resolves.toEqual({ success: true, sent: 0 });
    expect(firstSent).toEqual([]);
    expect(secondSent).toEqual(['event-1']);
    expect(first.add(queueEvent(appId, 2)).ok).toBe(true);
    await expect(first.flush()).resolves.toMatchObject({ success: true, sent: 1 });
    expect(firstSent).toEqual(['event-2']);
    first.dispose();
    second.dispose();
  });

  it('写入 claim 标记时来源新增事件，不会被非原子删除窗口丢失', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'requestIdleCallback',
      vi.fn(() => 1),
    );
    vi.stubGlobal('cancelIdleCallback', vi.fn());
    const appId = 'claim-concurrent-append';
    const sourceOwner = 'source';
    const sourceKey = ownerQueueKey(appId, sourceOwner);
    const sourceEvent = queueEvent(appId, 1);
    const appendedEvent = queueEvent(appId, 2);
    const backing = memoryStorage({
      [ownerManifestKey(appId)]: JSON.stringify([{ owner_id: sourceOwner, lease_until: 0 }]),
      [sourceKey]: JSON.stringify({
        version: 1,
        updated_at: Date.now(),
        owner_id: sourceOwner,
        lease_until: 0,
        events: [sourceEvent],
      }),
    });
    let appended = false;
    const storage: StorageLike = {
      get length() {
        return backing.length ?? 0;
      },
      getItem: (key) => backing.getItem(key),
      key: (index) => backing.key?.(index) ?? null,
      setItem: (key, value) => {
        backing.setItem(key, value);
        if (!appended && key === ownerClaimKey(appId, sourceOwner)) {
          appended = true;
          const source = JSON.parse(backing.getItem(sourceKey) ?? '{}') as {
            readonly events?: readonly ReportEvent[];
          };
          backing.setItem(
            sourceKey,
            JSON.stringify({
              version: 1,
              updated_at: Date.now(),
              owner_id: sourceOwner,
              lease_until: 0,
              events: [...(source.events ?? []), appendedEvent],
            }),
          );
        }
      },
      removeItem: (key) => backing.removeItem(key),
    };
    const sent: string[] = [];
    const queue = new QueueManager({
      appId,
      persist: true,
      storage,
      sendBatch: async (items) => {
        sent.push(...items.map((item) => item.event_id));
        return ok(undefined);
      },
    });

    await expect(queue.flush()).resolves.toMatchObject({ success: true, sent: 1 });
    await Promise.resolve();
    await expect(queue.flush()).resolves.toMatchObject({ success: true, sent: 1 });
    expect(sent).toEqual(['event-1', 'event-2']);
    queue.dispose();
  });

  it('claim 标记读取失败或 localStorage 被清空时不会误删内存事件', async () => {
    const appId = 'claim-read-state';
    const backing = memoryStorage();
    const sent: string[] = [];
    const storage: StorageLike = {
      get length() {
        return backing.length ?? 0;
      },
      getItem: (key) => {
        if (key.startsWith(`_tracker_queue_claim_v2_${appId.length}:${appId}:`)) {
          throw new Error('claim temporarily unreadable');
        }
        return backing.getItem(key);
      },
      key: (index) => backing.key?.(index) ?? null,
      setItem: (key, value) => backing.setItem(key, value),
      removeItem: (key) => backing.removeItem(key),
    };
    const queue = new QueueManager({
      appId,
      persist: true,
      storage,
      sendBatch: async (items) => {
        sent.push(...items.map((item) => item.event_id));
        return ok(undefined);
      },
    });
    queue.add(queueEvent(appId, 1));
    for (const key of storageKeys(backing)) backing.removeItem(key);

    await expect(queue.flush()).resolves.toMatchObject({ success: true, sent: 1 });
    expect(sent).toEqual(['event-1']);
    queue.dispose();
  });

  it('preservedQueue 满容量时暂缓接管，不删除最早缓存或孤儿来源', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'requestIdleCallback',
      vi.fn(() => 1),
    );
    vi.stubGlobal('cancelIdleCallback', vi.fn());
    const appId = 'preserved-claim-cap';
    const storage = memoryStorage();
    const queue = new QueueManager({
      appId,
      persist: true,
      storage,
      sendBatch: async () => ok(undefined),
    });
    for (let index = 0; index < 1000; index += 1) {
      expect(queue.add(queueEvent(appId, index)).ok).toBe(true);
    }
    const targetKey = storageKeys(storage).find((key) => key.startsWith(ownerQueuePrefix(appId)));
    expect(targetKey).toBeDefined();
    queue.clear(true);

    const sourceOwner = 'capacity-source';
    const sourceKey = ownerQueueKey(appId, sourceOwner);
    storage.setItem(
      sourceKey,
      JSON.stringify({
        version: 1,
        updated_at: Date.now(),
        owner_id: sourceOwner,
        lease_until: 0,
        events: [queueEvent(appId, 1000)],
      }),
    );
    storage.setItem(
      ownerManifestKey(appId),
      JSON.stringify([{ owner_id: sourceOwner, lease_until: 0 }]),
    );
    await vi.advanceTimersByTimeAsync(30_000);

    expect(storage.getItem(sourceKey)).not.toBeNull();
    expect(storage.getItem(ownerClaimKey(appId, sourceOwner))).toBeNull();
    const target = JSON.parse(storage.getItem(targetKey ?? '') ?? '{}') as {
      readonly events?: readonly ReportEvent[];
    };
    expect(target.events).toHaveLength(1000);
    expect(target.events?.[0]?.event_id).toBe('event-0');
    expect(target.events?.at(-1)?.event_id).toBe('event-999');
    expect(queue.add(queueEvent(appId, 2000)).ok).toBe(true);
    const afterAdd = JSON.parse(storage.getItem(targetKey ?? '') ?? '{}') as {
      readonly events?: readonly ReportEvent[];
    };
    expect(afterAdd.events?.[0]?.event_id).toBe('event-0');
    await expect(queue.flush()).resolves.toMatchObject({ success: true, sent: 1 });
    queue.dispose();
  });

  it('独立 lease 不受过期 manifest 覆盖，并在租约到期后由 heartbeat 接管', async () => {
    vi.useFakeTimers();
    const nowValue = 1_800_000_000_000;
    vi.setSystemTime(nowValue);
    const appId = 'heartbeat-lease';
    const staleOwner = 'stale-owner';
    const staleKey = ownerQueueKey(appId, staleOwner);
    const storage = memoryStorage({
      [ownerManifestKey(appId)]: JSON.stringify([{ owner_id: staleOwner, lease_until: 0 }]),
      [staleKey]: JSON.stringify({
        version: 1,
        updated_at: nowValue,
        owner_id: staleOwner,
        lease_until: 0,
        events: [queueEvent(appId, 1)],
      }),
      [ownerLeaseKey(appId, staleOwner)]: String(nowValue + 45_000),
    });
    const sentIds: string[] = [];
    const queue = new QueueManager({
      appId,
      ownerId: 'current',
      persist: true,
      storage,
      sendBatch: async (items) => {
        sentIds.push(...items.map((item) => item.event_id));
        return ok(undefined);
      },
    });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(sentIds).toEqual([]);
    expect(storage.getItem(staleKey)).not.toBeNull();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(storage.getItem(staleKey)).not.toBeNull();
    expect(storage.getItem(ownerClaimKey(appId, staleOwner))).not.toBeNull();
    await expect(queue.flush()).resolves.toMatchObject({ success: true, sent: 1 });

    expect(sentIds).toEqual(['event-1']);
    expect(storage.getItem(ownerLeaseKey(appId, staleOwner))).toBeNull();
    queue.dispose();
  });

  it('heartbeat 在请求 pending 时只向队尾接管，不破坏正在发送的批次', async () => {
    vi.useFakeTimers();
    const nowValue = 1_800_000_000_000;
    vi.setSystemTime(nowValue);
    const appId = 'heartbeat-inflight';
    const staleOwner = 'stale-owner';
    const staleKey = ownerQueueKey(appId, staleOwner);
    const storage = memoryStorage({
      [ownerManifestKey(appId)]: JSON.stringify([
        { owner_id: staleOwner, lease_until: nowValue + 30_000 },
      ]),
      [staleKey]: JSON.stringify({
        version: 1,
        updated_at: nowValue,
        owner_id: staleOwner,
        lease_until: nowValue + 30_000,
        events: [queueEvent(appId, 1)],
      }),
      [ownerLeaseKey(appId, staleOwner)]: String(nowValue + 30_000),
    });
    const batches: string[][] = [];
    let resolveFirst: (() => void) | undefined;
    const send = vi.fn((items: readonly ReportEvent[]) => {
      batches.push(items.map((item) => item.event_id));
      if (batches.length > 1) return Promise.resolve(ok(undefined));
      return new Promise<Result<void, TrackerError>>((resolve) => {
        resolveFirst = () => resolve(ok(undefined));
      });
    });
    const queue = new QueueManager({
      appId,
      ownerId: 'current',
      persist: true,
      storage,
      sendBatch: send,
    });
    queue.add(queueEvent(appId, 2));
    const flushing = queue.flush(120_000);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(storage.getItem(staleKey)).not.toBeNull();
    expect(storage.getItem(ownerClaimKey(appId, staleOwner))).not.toBeNull();
    resolveFirst?.();

    await expect(flushing).resolves.toEqual({ success: true, sent: 2 });
    expect(batches).toEqual([['event-2'], ['event-1']]);
    queue.dispose();
  });

  it('v2 命名空间隔离相似 appId，并拒绝 legacy 与保留前缀碰撞', () => {
    const otherAppId = 'shop_admin';
    const otherKey = ownerQueueKey(otherAppId, 'owner');
    const otherValue = JSON.stringify({
      version: 1,
      updated_at: Date.now(),
      owner_id: 'owner',
      lease_until: 0,
      events: [queueEvent(otherAppId, 1)],
    });
    const storage = memoryStorage({ [otherKey]: otherValue });
    const queue = new QueueManager({
      appId: 'shop',
      persist: true,
      storage,
      sendBatch: async () => ok(undefined),
    });
    expect(storage.getItem(otherKey)).toBe(otherValue);
    queue.dispose();

    const protectedEntries = [
      [ownerQueueKey('x', 'ownerA'), 'v2_1:x:ownerA'],
      [ownerManifestKey('x'), 'manifest_v2_1:x'],
      [ownerLeaseKey('x', 'ownerA'), 'lease_v2_1:x:ownerA'],
    ] as const;
    for (const [protectedKey, appId] of protectedEntries) {
      const protectedStorage = memoryStorage({ [protectedKey]: 'must-stay' });
      const protectedQueue = new QueueManager({
        appId,
        persist: true,
        storage: protectedStorage,
        sendBatch: async () => ok(undefined),
      });
      protectedQueue.clear(false);
      protectedQueue.dispose();
      expect(protectedStorage.getItem(protectedKey)).toBe('must-stay');
    }
  });

  it('目标持久化写入失败时保留孤儿来源 key', () => {
    vi.useFakeTimers();
    const appId = 'claim-write-failure';
    const sourceOwner = 'source';
    const sourceKey = ownerQueueKey(appId, sourceOwner);
    const backing = memoryStorage({
      [ownerManifestKey(appId)]: JSON.stringify([{ owner_id: sourceOwner, lease_until: 0 }]),
      [sourceKey]: JSON.stringify({
        version: 1,
        updated_at: Date.now(),
        owner_id: sourceOwner,
        lease_until: 0,
        events: [queueEvent(appId, 1)],
      }),
    });
    const storage: StorageLike = {
      get length() {
        return backing.length ?? 0;
      },
      getItem: (key) => backing.getItem(key),
      key: (index) => backing.key?.(index) ?? null,
      setItem: (key, value) => {
        if (key.startsWith(ownerQueuePrefix(appId)) && key !== sourceKey) {
          throw new Error('quota exceeded');
        }
        backing.setItem(key, value);
      },
      removeItem: (key) => backing.removeItem(key),
    };
    const queue = new QueueManager({
      appId,
      persist: true,
      storage,
      sendBatch: async () => ok(undefined),
    });

    expect(storage.getItem(sourceKey)).not.toBeNull();
    queue.dispose();
  });

  it('孤儿来源读取异常时保守保留原 key', () => {
    const appId = 'claim-read-failure';
    const sourceOwner = 'source';
    const sourceKey = ownerQueueKey(appId, sourceOwner);
    const backing = memoryStorage({
      [ownerManifestKey(appId)]: JSON.stringify([{ owner_id: sourceOwner, lease_until: 0 }]),
      [sourceKey]: JSON.stringify({
        version: 1,
        updated_at: Date.now(),
        owner_id: sourceOwner,
        lease_until: 0,
        events: [queueEvent(appId, 1)],
      }),
    });
    const storage: StorageLike = {
      get length() {
        return backing.length ?? 0;
      },
      getItem: (key) => {
        if (key === sourceKey) throw new Error('temporarily unreadable');
        return backing.getItem(key);
      },
      key: (index) => backing.key?.(index) ?? null,
      setItem: (key, value) => backing.setItem(key, value),
      removeItem: (key) => backing.removeItem(key),
    };
    const queue = new QueueManager({
      appId,
      persist: true,
      storage,
      sendBatch: async () => ok(undefined),
    });

    expect(backing.getItem(sourceKey)).not.toBeNull();
    queue.dispose();
  });

  it('过期 claim 清理时来源删除失败会保留 tombstone，避免旧事件再次接管', async () => {
    vi.useFakeTimers();
    const nowValue = 1_800_000_000_000;
    vi.setSystemTime(nowValue);
    vi.stubGlobal(
      'requestIdleCallback',
      vi.fn(() => 1),
    );
    vi.stubGlobal('cancelIdleCallback', vi.fn());
    const appId = 'expired-claim-remove-failure';
    const sourceOwner = 'frozen-source';
    const sourceKey = ownerQueueKey(appId, sourceOwner);
    const claimKey = ownerClaimKey(appId, sourceOwner);
    const backing = memoryStorage({
      [ownerManifestKey(appId)]: JSON.stringify([{ owner_id: sourceOwner, lease_until: 0 }]),
      [sourceKey]: JSON.stringify({
        version: 1,
        updated_at: nowValue,
        owner_id: sourceOwner,
        lease_until: 0,
        events: [queueEvent(appId, 1)],
      }),
      [claimKey]: JSON.stringify({
        version: 1,
        source_owner: sourceOwner,
        claimed_by: 'previous-owner',
        claimed_at: nowValue - 7 * 24 * 60 * 60 * 1000 - 1,
        event_ids: ['event-1'],
      }),
    });
    let sourceRemovalFailed = false;
    const storage: StorageLike = {
      get length() {
        return backing.length ?? 0;
      },
      getItem: (key) => backing.getItem(key),
      key: (index) => backing.key?.(index) ?? null,
      setItem: (key, value) => backing.setItem(key, value),
      removeItem: (key) => {
        if (key === sourceKey && !sourceRemovalFailed) {
          sourceRemovalFailed = true;
          throw new Error('remove denied');
        }
        backing.removeItem(key);
      },
    };
    const sent: string[] = [];
    const queue = new QueueManager({
      appId,
      persist: true,
      storage,
      sendBatch: async (items) => {
        sent.push(...items.map((item) => item.event_id));
        return ok(undefined);
      },
    });

    await expect(queue.flush()).resolves.toEqual({ success: true, sent: 0 });
    expect(sent).toEqual([]);
    expect(backing.getItem(sourceKey)).not.toBeNull();
    expect(backing.getItem(claimKey)).not.toBeNull();
    queue.dispose();
  });

  it('跨 owner 接管同时受 2 MiB 完整快照约束，空间释放后继续恢复', async () => {
    vi.useFakeTimers();
    const appId = 'claim-byte-budget';
    const owners = ['first', 'second'] as const;
    const largeEvents = (offset: number): ReportEvent[] =>
      Array.from({ length: 30 }, (_, index) => ({
        ...queueEvent(appId, offset + index),
        payload: { data: 'x'.repeat(40 * 1024) },
      }));
    const storage = memoryStorage({
      [ownerManifestKey(appId)]: JSON.stringify(
        owners.map((owner_id) => ({ owner_id, lease_until: 0 })),
      ),
      [ownerQueueKey(appId, owners[0])]: JSON.stringify({
        version: 1,
        updated_at: Date.now(),
        owner_id: owners[0],
        lease_until: 0,
        events: largeEvents(0),
      }),
      [ownerQueueKey(appId, owners[1])]: JSON.stringify({
        version: 1,
        updated_at: Date.now(),
        owner_id: owners[1],
        lease_until: 0,
        events: largeEvents(100),
      }),
    });
    const send = vi.fn(async () => ok(undefined));
    const queue = new QueueManager({
      appId,
      persist: true,
      storage,
      sendBatch: send,
    });

    expect(owners.filter((owner) => storage.getItem(ownerClaimKey(appId, owner)) !== null)).toEqual(
      ['first'],
    );
    await expect(queue.flush()).resolves.toMatchObject({ success: true, sent: 30 });
    expect(storage.getItem(ownerClaimKey(appId, 'second'))).not.toBeNull();
    await expect(queue.flush()).resolves.toMatchObject({ success: true, sent: 30 });
    expect(send).toHaveBeenCalledTimes(60);
    queue.dispose();
  });

  it('恢复持久化队列时逐条过滤损坏事件', async () => {
    const valid = { ...event(1), app_id: 'filtered' };
    const emptyFields = { ...valid, event_id: '', event_type: '' };
    const invalidOptionalField = { ...valid, browser: 42 } as unknown as ReportEvent;
    const storage = memoryStorage({
      _tracker_queue_filtered: JSON.stringify([
        null,
        { foo: 'bar' },
        emptyFields,
        invalidOptionalField,
        valid,
      ]),
    });
    const queue = new QueueManager({
      appId: 'filtered',
      persist: true,
      storage,
      sendBatch: async (items) => {
        expect(items).toHaveLength(1);
        return ok(undefined);
      },
    });
    expect((await queue.flush()).sent).toBe(1);
  });

  it('恢复离线队列时 idle API 抛错仍退回定时器', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', () => {
      throw new Error('idle unavailable');
    });
    const stored = { ...event(1), app_id: 'restore-fallback' };
    const send = vi.fn(async () => ok(undefined));
    const queue = new QueueManager({
      appId: 'restore-fallback',
      persist: true,
      storage: memoryStorage({
        '_tracker_queue_restore-fallback': JSON.stringify([stored]),
      }),
      sendBatch: send,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledOnce();
    expect((await queue.flush()).sent).toBe(0);
  });

  it('入队边界拒绝循环引用，不让毒事件进入持久化队列', () => {
    const queue = new QueueManager({
      appId: 'circular-persist',
      persist: true,
      storage: memoryStorage(),
      sendBatch: async () => ok(undefined),
    });
    const payload: Record<string, unknown> = {};
    payload.self = payload;
    const circular = { ...queueEvent('circular-persist', 1), payload } as ReportEvent;
    const result = queue.add(circular);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('INVALID_EVENT');
    queue.clear();
  });

  it('拒绝跨 app 事件，并允许重复 dispose', () => {
    const queue = new QueueManager({
      appId: 'expected-app',
      persist: false,
      storage: memoryStorage(),
      sendBatch: async () => ok(undefined),
    });

    const result = queue.add(queueEvent('other-app', 1));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('INVALID_EVENT');
    expect(() => {
      queue.dispose();
      queue.dispose();
    }).not.toThrow();
  });

  it('连续失败达到自动重试上限后，新事件会重新开启退避周期', async () => {
    vi.useFakeTimers();
    const send = vi.fn(async () => err(toTrackerError('NETWORK_ERROR', 'offline')));
    const queue = new QueueManager({
      appId: 'retry-limit',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });
    queue.add(queueEvent('retry-limit', 1));

    await vi.runAllTimersAsync();
    expect(send).toHaveBeenCalledTimes(6);

    queue.add(queueEvent('retry-limit', 2));
    await vi.advanceTimersByTimeAsync(0);
    expect(send).toHaveBeenCalledTimes(7);
    queue.dispose();
  });

  it('浏览器恢复 online 时取消等待并立即重试', async () => {
    let attempts = 0;
    const send = vi.fn(async () => {
      attempts += 1;
      return attempts === 1 ? err(toTrackerError('NETWORK_ERROR', 'offline')) : ok(undefined);
    });
    const queue = new QueueManager({
      appId: 'online-retry',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });
    queue.add(queueEvent('online-retry', 1));
    expect((await queue.flush()).success).toBe(false);

    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await expect(queue.flush()).resolves.toEqual({ success: true, sent: 1 });
    queue.dispose();
  });

  it('只接管租约过期的孤儿队列，并兼容缺失或损坏的 owner 数据', async () => {
    const nowValue = 1_800_000_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(nowValue);
    const appId = 'lease-app';
    const envelope = (
      ownerId: string,
      leaseUntil: number | string,
      events: readonly ReportEvent[],
    ): string =>
      JSON.stringify({
        version: 1,
        updated_at: nowValue,
        owner_id: ownerId,
        lease_until: leaseUntil,
        events,
      });
    const storage = memoryStorage({
      [ownerManifestKey(appId)]: JSON.stringify([
        { owner_id: 'active', lease_until: nowValue + 60_000 },
        { owner_id: 'expired', lease_until: 0 },
        { owner_id: 'missing', lease_until: 0 },
        { owner_id: '', lease_until: 0 },
        { owner_id: 'invalid', lease_until: 'later' },
      ]),
      [ownerQueueKey(appId, 'active')]: envelope('active', nowValue + 60_000, [
        queueEvent(appId, 1),
      ]),
      [ownerQueueKey(appId, 'expired')]: envelope('expired', 0, [queueEvent(appId, 2)]),
      [ownerQueueKey(appId, 'unlisted')]: envelope('unlisted', 0, [queueEvent(appId, 2)]),
      [ownerQueueKey(appId, 'invalid-lease')]: envelope('invalid-lease', 'bad', [
        queueEvent(appId, 3),
      ]),
      [ownerQueueKey(appId, 'corrupt')]: '{bad-json',
    });
    const sentIds: string[] = [];
    const queue = new QueueManager({
      appId,
      ownerId: 'current',
      persist: true,
      storage,
      sendBatch: async (items) => {
        sentIds.push(...items.map((item) => item.event_id));
        return ok(undefined);
      },
    });

    expect((await queue.flush()).sent).toBe(2);
    expect(sentIds).toEqual(['event-2', 'event-3']);
    expect(storage.getItem(ownerQueueKey(appId, 'active'))).toContain('event-1');
    expect(storage.getItem(ownerQueueKey(appId, 'expired'))).not.toBeNull();
    expect(storage.getItem(ownerClaimKey(appId, 'expired'))).not.toBeNull();
    expect(storage.getItem(ownerQueueKey(appId, 'corrupt'))).toBeNull();

    for (const key of storageKeys(storage)) {
      if (key.startsWith(`${ownerQueuePrefix(appId)}current_`)) storage.removeItem(key);
    }
    queue.dispose();
    now.mockRestore();
  });

  it('丢弃过期、未来时间和超限缓存，恢复数量最多为队列容量', async () => {
    const nowValue = 1_800_000_000_000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(nowValue);
    const staleCases = [
      { appId: 'expired-cache', updatedAt: nowValue - 8 * 24 * 60 * 60 * 1000 },
      { appId: 'future-cache', updatedAt: nowValue + 1 },
      { appId: 'invalid-time-cache', updatedAt: 'invalid' },
    ] as const;
    for (const { appId, updatedAt } of staleCases) {
      const key = `_tracker_queue_${appId}`;
      const storage = memoryStorage({
        [key]: JSON.stringify({
          version: 1,
          updated_at: updatedAt,
          events: [queueEvent(appId, 1)],
        }),
      });
      const queue = new QueueManager({
        appId,
        persist: true,
        storage,
        sendBatch: async () => ok(undefined),
      });
      expect((await queue.flush()).sent).toBe(0);
      expect(storage.getItem(key)).toBeNull();
      queue.dispose();
    }

    const oversized = new QueueManager({
      appId: 'oversized-cache',
      persist: true,
      storage: memoryStorage({
        '_tracker_queue_oversized-cache': 'x'.repeat(2 * 1024 * 1024 + 1),
      }),
      sendBatch: async () => ok(undefined),
    });
    expect((await oversized.flush()).sent).toBe(0);

    const restoredEvents = Array.from({ length: 1005 }, (_, index) =>
      queueEvent('restore-capacity', index),
    );
    const capped = new QueueManager({
      appId: 'restore-capacity',
      persist: true,
      storage: memoryStorage({
        '_tracker_queue_restore-capacity': JSON.stringify(restoredEvents),
      }),
      sendBatch: async () => ok(undefined),
    });
    expect((await capped.flush()).sent).toBe(1000);
    capped.dispose();
    now.mockRestore();
  });

  it('持久化缓存按 2 MiB 上限保留较新的完整事件', () => {
    const storage = memoryStorage();
    const queue = new QueueManager({
      appId: 'persist-bytes',
      persist: true,
      storage,
      sendBatch: async () => ok(undefined),
    });
    for (let index = 0; index < 48; index += 1) {
      expect(
        queue.add({
          ...queueEvent('persist-bytes', index),
          payload: { data: 'x'.repeat(44 * 1024) },
        }).ok,
      ).toBe(true);
    }

    const persistedKey = storageKeys(storage).find((key) =>
      key.startsWith(ownerQueuePrefix('persist-bytes')),
    );
    const stored = persistedKey ? storage.getItem(persistedKey) : null;
    expect(stored).not.toBeNull();
    expect(new TextEncoder().encode(stored ?? '').byteLength).toBeLessThanOrEqual(2 * 1024 * 1024);
    const parsed = JSON.parse(stored ?? '{}') as { readonly events?: readonly ReportEvent[] };
    expect(parsed.events?.length).toBeLessThan(48);
    expect(parsed.events?.at(-1)?.event_id).toBe('event-47');
    queue.dispose();
  });
});

describe('transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('普通刷新优先 fetch，hidden 刷新优先 Beacon 并可降级', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const beacon = vi.fn((_url: string, _data?: BodyInit | null) => true);
    vi.stubGlobal('navigator', { sendBeacon: beacon });
    expect(
      (
        await sendBatch(
          { appId: 'a', reportUrl: '/events' },
          [event(1)],
          new AbortController().signal,
        )
      ).ok,
    ).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(beacon).not.toHaveBeenCalled();

    fetchMock.mockClear();
    expect(
      (
        await sendBatch(
          { appId: 'a', reportUrl: '/events', preferBeacon: true },
          [event(1)],
          new AbortController().signal,
        )
      ).ok,
    ).toBe(true);
    expect(beacon).toHaveBeenCalledOnce();
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubGlobal('navigator', { sendBeacon: vi.fn(() => false) });
    expect(
      (
        await sendBatch(
          { appId: 'a', reportUrl: '/events', preferBeacon: true },
          [event(1)],
          new AbortController().signal,
        )
      ).ok,
    ).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();

    vi.stubGlobal('navigator', {
      sendBeacon: vi.fn(() => {
        throw new Error('beacon');
      }),
    });
    expect(
      (await sendBatch({ appId: 'a', reportUrl: '/events' }, [], new AbortController().signal)).ok,
    ).toBe(true);
  });

  it('处理不支持、非 2xx、AbortError 和普通网络错误', async () => {
    vi.stubGlobal('navigator', undefined);
    vi.stubGlobal('fetch', undefined);
    const unsupported = await sendBatch(
      { appId: 'a', reportUrl: '/events' },
      [],
      new AbortController().signal,
    );
    expect(unsupported.ok).toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 500 })),
    );
    const failed = await sendBatch(
      { appId: 'a', reportUrl: '/events' },
      [],
      new AbortController().signal,
    );
    expect(failed.ok).toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new DOMException('aborted', 'AbortError');
      }),
    );
    const aborted = await sendBatch(
      { appId: 'a', reportUrl: '/events' },
      [],
      new AbortController().signal,
    );
    expect(aborted.ok).toBe(false);
    if (!aborted.ok) expect(aborted.error.code).toBe('ABORTED');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    const network = await sendBatch(
      { appId: 'a', reportUrl: '/events' },
      [],
      new AbortController().signal,
    );
    expect(network.ok).toBe(false);
    if (!network.ok) expect(network.error.code).toBe('NETWORK_ERROR');

    const controller = new AbortController();
    controller.abort();
    const preAborted = await sendBatch({ appId: 'a', reportUrl: '/events' }, [], controller.signal);
    expect(preAborted.ok).toBe(false);
  });

  it('没有 Blob 时 hidden 刷新仍可以用字符串 Beacon 发送', async () => {
    vi.stubGlobal('Blob', undefined);
    const beacon = vi.fn((_url: string, _data?: BodyInit | null) => true);
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('navigator', { sendBeacon: beacon });
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendBatch(
      { appId: 'blobless', reportUrl: '/events', preferBeacon: true },
      [event(1)],
      new AbortController().signal,
    );
    expect(result.ok).toBe(true);
    expect(beacon).toHaveBeenCalledOnce();
    expect(typeof beacon.mock.calls[0]?.[1]).toBe('string');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('循环引用 payload 返回类型化序列化错误', async () => {
    vi.stubGlobal('navigator', undefined);
    vi.stubGlobal('fetch', vi.fn());
    const payload: Record<string, unknown> = {};
    payload.self = payload;
    const cyclicEvent = { ...event(1), payload } as unknown as ReportEvent;
    const result = await sendBatch(
      { appId: 'cyclic', reportUrl: '/events' },
      [cyclicEvent],
      new AbortController().signal,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('INVALID_EVENT');
  });

  it('Beacon Blob 构造失败时安全降级到 fetch', async () => {
    class BrokenBlob {
      constructor() {
        throw new Error('blob');
      }
    }
    vi.stubGlobal('Blob', BrokenBlob);
    vi.stubGlobal('navigator', { sendBeacon: vi.fn(() => true) });
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendBatch(
      { appId: 'broken-blob', reportUrl: '/events', preferBeacon: true },
      [event(1)],
      new AbortController().signal,
    );
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('Beacon 能力 getter 抛错时仍降级到 fetch', async () => {
    vi.stubGlobal('navigator', {
      get sendBeacon(): never {
        throw new Error('beacon getter');
      },
    });
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const result = await sendBatch(
      { appId: 'beacon-getter', reportUrl: '/events', preferBeacon: true },
      [event(1)],
      new AbortController().signal,
    );
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('全局 fetch 或 navigator getter 抛错时返回不支持而不外抛', async () => {
    const fetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
    const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    try {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: undefined });
      Object.defineProperty(globalThis, 'fetch', {
        configurable: true,
        get(): never {
          throw new Error('fetch unavailable');
        },
      });
      expect(() => globalThis.fetch).toThrow('fetch unavailable');
      const fetchUnavailable = await sendBatch(
        { appId: 'fetch-getter', reportUrl: '/events' },
        [event(1)],
        new AbortController().signal,
      );
      expect(fetchUnavailable.ok).toBe(false);

      Object.defineProperty(globalThis, 'fetch', { configurable: true, value: undefined });
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        get(): never {
          throw new Error('navigator unavailable');
        },
      });
      expect(() => globalThis.navigator).toThrow('navigator unavailable');
      const navigatorUnavailable = await sendBatch(
        { appId: 'navigator-getter', reportUrl: '/events' },
        [event(1)],
        new AbortController().signal,
      );
      expect(navigatorUnavailable.ok).toBe(false);
    } finally {
      restoreGlobalProperty('fetch', fetchDescriptor);
      restoreGlobalProperty('navigator', navigatorDescriptor);
    }
  });
});

describe('utility fallbacks', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('filterUrl fallback 处理非法 URL 与编码异常', () => {
    expect(filterUrl('')).toBe('');
    expect(filterUrl('/path?token=abc&ok=1')).toContain('token=%5BREDACTED%5D');
    expect(filterUrl('://bad?%E0%A4%A=secret')).toContain('%E0%A4%A');
    expect(filterUrl('plain')).toBe('plain');
  });

  it('ID 在 crypto 不可用时仍能生成', () => {
    vi.stubGlobal('crypto', undefined);
    expect(generateId(4)).toHaveLength(4);
    expect(generateUUID()).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('throttle 的零延迟与取消分支', () => {
    vi.useFakeTimers();
    const callback = vi.fn();
    const immediate = throttle(callback, 0);
    immediate();
    expect(callback).toHaveBeenCalledOnce();
    immediate.cancel();
    vi.advanceTimersByTime(10);
    expect(callback).toHaveBeenCalledOnce();

    const delayed = throttle(callback, 100);
    delayed();
    delayed();
    vi.advanceTimersByTime(100);
    delayed();
    vi.advanceTimersByTime(100);
    expect(callback).toHaveBeenCalled();
  });
});
