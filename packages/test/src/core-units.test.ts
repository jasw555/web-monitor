import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ContextManager } from '../../core/src/context';
import { detectEnv, getPageTitle, getPageUrl } from '../../core/src/environment';
import { isAbortError, ok, toTrackerError } from '../../core/src/errors';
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
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
    removeItem: (key) => {
      values.delete(key);
    },
  };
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

describe('environment and context boundaries', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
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
    for (let index = 0; index < 11; index += 1) queue.add(event(index));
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
    abortQueue.add(event(1));
    const controller = new AbortController();
    const abortPromise = abortQueue.flush(1000, controller.signal);
    controller.abort();
    const aborted = await abortPromise;
    expect(aborted.error?.code).toBe('ABORTED');
  });

  it('超时后底层请求未收尾时仍复用同一个 flush Promise', async () => {
    vi.useFakeTimers();
    let resolveSend: (() => void) | undefined;
    const pendingSend = new Promise<Result<void, TrackerError>>((resolve) => {
      resolveSend = () => resolve(ok(undefined));
    });
    const send = vi.fn(async () => pendingSend);
    const queue = new QueueManager({
      appId: 'flush-lock',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });
    queue.add(event(1));
    const first = queue.flush(1);
    await vi.advanceTimersByTimeAsync(2);
    const timedOut = await first;
    expect(timedOut.success).toBe(false);
    expect(queue.flush(1)).toBe(first);
    expect(send).toHaveBeenCalledOnce();
    resolveSend?.();
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    expect(queue.flush(1)).not.toBe(first);
  });

  it('flush 接收已取消的外部 signal 时不启动网络请求', async () => {
    const send = vi.fn(async () => ok(undefined));
    const queue = new QueueManager({
      appId: 'pre-aborted-flush',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });
    queue.add(event(1));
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
    queue.add(event(1));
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
    queue.add(event(1));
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
    queue.add(event(1));
    const flushing = queue.flush(1000);
    queue.clear();
    queue.add(event(2));
    resolveSend?.();
    await flushing;
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    const next = await queue.flush(1000);
    expect(next.sent).toBe(1);
    expect(send).toHaveBeenCalledTimes(2);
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
    queue.add(event(1));
    idleCallback?.();
    await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
    queue.add(event(2));
    queue.clear();
    await vi.advanceTimersByTimeAsync(1);
    expect(send).toHaveBeenCalledOnce();

    const cancelQueue = new QueueManager({
      appId: 'cancel-idle-app',
      persist: false,
      storage: memoryStorage(),
      sendBatch: send,
    });
    cancelQueue.add(event(3));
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

    queue.add(event(1));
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
    expect(queue.add(event(0)).ok).toBe(false);

    const full = new QueueManager({
      appId: 'full-queue',
      persist: false,
      storage: memoryStorage(),
      sendBatch: async () => ok(undefined),
    });
    for (let index = 0; index < 1000; index += 1) {
      expect(full.add(event(index)).ok).toBe(true);
    }
    expect(full.add(event(1000)).ok).toBe(false);
    full.clear();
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

  it('持久化序列化失败时保留内存队列而不抛异常', () => {
    const queue = new QueueManager({
      appId: 'circular-persist',
      persist: true,
      storage: memoryStorage(),
      sendBatch: async () => ok(undefined),
    });
    const payload: Record<string, unknown> = {};
    payload.self = payload;
    const circular = { ...event(1), payload };
    expect(queue.add(circular).ok).toBe(true);
    queue.clear();
  });
});

describe('transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('Beacon 成功时不调用 fetch，失败时降级 fetch', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', { sendBeacon: vi.fn(() => true) });
    expect(
      (
        await sendBatch(
          { appId: 'a', reportUrl: '/events' },
          [event(1)],
          new AbortController().signal,
        )
      ).ok,
    ).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    vi.stubGlobal('navigator', { sendBeacon: vi.fn(() => false) });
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

  it('没有 Blob 时仍可通过 Beacon/fetch 发送', async () => {
    vi.stubGlobal('Blob', undefined);
    vi.stubGlobal('navigator', { sendBeacon: vi.fn(() => false) });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(null, { status: 204 })),
    );
    const result = await sendBatch(
      { appId: 'blobless', reportUrl: '/events' },
      [event(1)],
      new AbortController().signal,
    );
    expect(result.ok).toBe(true);
  });

  it('循环引用 payload 返回类型化序列化错误', async () => {
    vi.stubGlobal('navigator', undefined);
    vi.stubGlobal('fetch', vi.fn());
    const payload: Record<string, unknown> = {};
    payload.self = payload;
    const result = await sendBatch(
      { appId: 'cyclic', reportUrl: '/events' },
      [{ ...event(1), payload }],
      new AbortController().signal,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('NETWORK_ERROR');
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
      { appId: 'broken-blob', reportUrl: '/events' },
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
      { appId: 'beacon-getter', reportUrl: '/events' },
      [event(1)],
      new AbortController().signal,
    );
    expect(result.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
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
