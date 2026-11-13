import { afterEach, describe, expect, it, vi } from 'vitest';

import { ActionPlugin } from '../../plugin-action/src';
import { ErrorPlugin } from '../../plugin-error/src';
import { PerformancePlugin } from '../../plugin-performance/src';
import { PVPlugin } from '../../plugin-pv/src';
import type { EventInput, PluginContext } from '../../core/src/types';

function contextFor(events: EventInput[]): PluginContext {
  return {
    report: (input) => {
      events.push(input);
      return { ok: true, value: undefined };
    },
    addListener: (target, type, listener, options) => {
      target.addEventListener(type, listener, options);
      return () => target.removeEventListener(type, listener, options);
    },
  };
}

function contextWithThrowingReport(): PluginContext {
  return {
    report: () => {
      throw new Error('host report failed');
    },
    addListener: (target, type, listener, options) => {
      target.addEventListener(type, listener, options);
      return () => target.removeEventListener(type, listener, options);
    },
  };
}

function contextWithThrowingCleanup(events: EventInput[]): PluginContext {
  return {
    report: (input) => {
      events.push(input);
      return { ok: true, value: undefined };
    },
    addListener: (target, type, listener, options) => {
      target.addEventListener(type, listener, options);
      return () => {
        target.removeEventListener(type, listener, options);
        throw new Error('host cleanup failed');
      };
    },
  };
}

function persistedPageShow(): Event {
  const event = new Event('pageshow');
  Object.defineProperty(event, 'persisted', { configurable: true, value: true });
  return event;
}

function trustedEvent(type: string): Event {
  const event = new Event(type);
  Object.defineProperty(event, 'isTrusted', { configurable: true, value: true });
  return event;
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  window.onerror = null;
  history.replaceState({}, '', '/');
});

describe('ErrorPlugin', () => {
  it('捕获脚本错误和 rejection，并对 source、stack、reason 脱敏', () => {
    const events: EventInput[] = [];
    const previous = vi.fn(() => false);
    window.onerror = previous;
    const cleanup = new ErrorPlugin().apply(contextFor(events));
    const error = new Error('boom');
    error.stack = 'at https://example.test/#/callback?client_secret=stack-secret';

    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'boom',
        filename: 'https://example.test/app.js?refresh_token=source-secret',
        lineno: 3,
        colno: 4,
        error,
      }),
    );
    const rejection = new Event('unhandledrejection');
    Object.defineProperty(rejection, 'reason', {
      configurable: true,
      value: 'failed?auth_token=reason-secret',
    });
    window.dispatchEvent(rejection);

    expect(events.map((item) => item.event_type)).toEqual(['error', 'error']);
    expect(JSON.stringify(events)).not.toContain('source-secret');
    expect(JSON.stringify(events)).not.toContain('stack-secret');
    expect(JSON.stringify(events)).not.toContain('reason-secret');
    if (typeof cleanup === 'function') cleanup();
    expect(window.onerror).toBe(previous);
  });

  it('通过 capture error 采集资源加载失败且不上传 hash token', () => {
    const events: EventInput[] = [];
    const cleanup = new ErrorPlugin().apply(contextFor(events));
    const image = document.createElement('img');
    image.src = 'https://cdn.example.test/pixel.png#client_secret=resource-secret';
    document.body.append(image);
    image.dispatchEvent(new Event('error'));
    image.dispatchEvent(new Event('error'));

    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      message: 'Resource failed to load',
      target_tag: 'img',
    });
    expect(JSON.stringify(events[0])).not.toContain('resource-secret');
    if (typeof cleanup === 'function') cleanup();
  });

  it('同一插件对象可多处复用，并支持 Tracker 任意关闭顺序', () => {
    const firstEvents: EventInput[] = [];
    const secondEvents: EventInput[] = [];
    const previous = vi.fn(() => false);
    window.onerror = previous;
    const plugin = new ErrorPlugin();
    const cleanupFirst = plugin.apply(contextFor(firstEvents));
    const cleanupSecond = plugin.apply(contextFor(secondEvents));

    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'first',
        filename: 'https://example.test/a.js',
        lineno: 1,
        colno: 1,
      }),
    );
    if (typeof cleanupFirst === 'function') cleanupFirst();
    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'second',
        filename: 'https://example.test/b.js',
        lineno: 2,
        colno: 2,
      }),
    );
    expect(firstEvents).toHaveLength(1);
    expect(secondEvents).toHaveLength(2);

    if (typeof cleanupSecond === 'function') cleanupSecond();
    expect(window.onerror).toBe(previous);
    expect(() => cleanupSecond?.()).not.toThrow();
  });

  it('任意 rejection reason 都有可读兜底消息', () => {
    const events: EventInput[] = [];
    const cleanup = new ErrorPlugin().apply(contextFor(events));
    const rejection = new Event('unhandledrejection');
    Object.defineProperty(rejection, 'reason', { configurable: true, value: [] });
    window.dispatchEvent(rejection);
    expect(events[0]?.payload?.message).toBe('[unknown error]');
    if (typeof cleanup === 'function') cleanup();
  });

  it('脚本 ErrorEvent 只上报一次，report 异常不改变宿主 handler', () => {
    const previous = vi.fn(() => false);
    window.onerror = previous;
    const cleanup = new ErrorPlugin().apply(contextWithThrowingReport());
    expect(() => window.dispatchEvent(new ErrorEvent('error', { message: 'boom' }))).not.toThrow();
    expect(window.onerror).toBe(previous);
    if (typeof cleanup === 'function') cleanup();
  });

  it('两个独立插件实例可反序清理，资源与 rejection 的异常结构会被安全忽略', () => {
    const firstEvents: EventInput[] = [];
    const secondEvents: EventInput[] = [];
    const previous = vi.fn(() => false);
    window.onerror = previous;
    const cleanupFirst = new ErrorPlugin().apply(contextFor(firstEvents));
    const cleanupSecond = new ErrorPlugin().apply(contextFor(secondEvents));

    if (typeof cleanupSecond === 'function') cleanupSecond();
    window.dispatchEvent(new ErrorEvent('error', { message: 'active' }));
    expect(firstEvents).toHaveLength(1);
    expect(secondEvents).toHaveLength(0);

    const malformed = new Event('unhandledrejection');
    Object.defineProperty(malformed, 'reason', {
      configurable: true,
      get: () => {
        throw new Error('broken reason');
      },
    });
    expect(() => window.dispatchEvent(malformed)).not.toThrow();
    expect(() => window.dispatchEvent(new Event('error'))).not.toThrow();

    if (typeof cleanupFirst === 'function') cleanupFirst();
    expect(window.onerror).toBe(previous);
  });

  it('非浏览器环境安全降级，cleanup 中宿主异常不影响幂等性', () => {
    const events: EventInput[] = [];
    const cleanup = new ErrorPlugin().apply(contextWithThrowingCleanup(events));
    expect(() => cleanup?.()).not.toThrow();
    expect(() => cleanup?.()).not.toThrow();

    vi.stubGlobal('window', undefined);
    const noop = new ErrorPlugin().apply(contextFor(events));
    expect(() => noop?.()).not.toThrow();
  });

  it('URL API 异常时仍按文本脱敏，资源去重缓存达到上限后安全淘汰', () => {
    const events: EventInput[] = [];
    const cleanup = new ErrorPlugin().apply(contextFor(events));
    const image = document.createElement('img');
    document.body.append(image);
    vi.stubGlobal(
      'URL',
      class BrokenUrl {
        public constructor() {
          throw new Error('URL unavailable');
        }
      },
    );

    for (let index = 0; index <= 256; index += 1) {
      image.src = `https://cdn.example.test/${index}.png?token=private-${index}`;
      image.dispatchEvent(new Event('error'));
    }
    const unstringifiable = {
      [Symbol.toPrimitive]: () => {
        throw new Error('cannot stringify');
      },
    };
    const rejection = new Event('unhandledrejection');
    Object.defineProperty(rejection, 'reason', { configurable: true, value: unstringifiable });
    window.dispatchEvent(rejection);

    expect(events).toHaveLength(258);
    expect(JSON.stringify(events)).not.toContain('private-256');
    expect(events.at(-1)?.payload?.reason).toBe('[unserializable]');
    if (typeof cleanup === 'function') cleanup();
  });

  it('Window 的错误监听能力受限时，安装与清理仍保持无异常', () => {
    let installedHandler: OnErrorEventHandler = null;
    let rejectSet = false;
    const fakeWindow = {
      get onerror(): OnErrorEventHandler {
        return installedHandler;
      },
      set onerror(handler: OnErrorEventHandler) {
        if (rejectSet) throw new Error('onerror is read-only');
        installedHandler = handler;
      },
      addEventListener: () => {
        throw new Error('listeners unavailable');
      },
      removeEventListener: () => {
        throw new Error('listeners unavailable');
      },
    } as unknown as Window;
    vi.stubGlobal('window', fakeWindow);
    const cleanup = new ErrorPlugin().apply(contextFor([]));
    rejectSet = true;
    expect(() => cleanup?.()).not.toThrow();
    const installFailureCleanup = new ErrorPlugin().apply(contextFor([]));
    expect(() => installFailureCleanup?.()).not.toThrow();
  });

  it('非标准资源目标只采集存在字段，非法 rejection 事件直接忽略', () => {
    const events: EventInput[] = [];
    const listeners = new Map<string, EventListener>();
    let handler: OnErrorEventHandler = null;
    const fakeWindow = {
      location: { href: 'https://app.example.test/' },
      get onerror(): OnErrorEventHandler {
        return handler;
      },
      set onerror(value: OnErrorEventHandler) {
        handler = value;
      },
      addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => {
        if (typeof listener === 'function') listeners.set(type, listener);
      },
      removeEventListener: (type: string) => listeners.delete(type),
    } as unknown as Window;
    vi.stubGlobal('window', fakeWindow);
    const cleanup = new ErrorPlugin().apply(contextFor(events));
    listeners.get('error')?.({ target: { tagName: 'SCRIPT' } } as unknown as Event);
    listeners.get('error')?.({
      target: { href: 'https://cdn.example.test/a.css?token=resource-value' },
    } as unknown as Event);
    listeners.get('error')?.({ target: null } as unknown as Event);
    listeners.get('unhandledrejection')?.(null as unknown as Event);

    expect(events).toHaveLength(2);
    expect(events[0]?.payload).not.toHaveProperty('source');
    expect(events[1]?.payload).not.toHaveProperty('target_tag');
    expect(JSON.stringify(events)).not.toContain('resource-value');
    if (typeof cleanup === 'function') cleanup();
  });
});

interface ObserverList {
  getEntries(): PerformanceEntry[];
}

function installPerformanceObserverMock(): {
  emit: (type: string, entries: PerformanceEntry[]) => void;
  queue: (type: string, entries: PerformanceEntry[]) => void;
  disconnect: ReturnType<typeof vi.fn>;
} {
  const callbacks = new Map<string, (list: ObserverList) => void>();
  const queuedRecords = new Map<string, PerformanceEntry[]>();
  const disconnect = vi.fn();

  class MockObserver {
    public static supportedEntryTypes = [
      'paint',
      'largest-contentful-paint',
      'layout-shift',
      'first-input',
    ];

    private readonly callback: (list: ObserverList) => void;
    private entryType = '';

    public constructor(callback: (list: ObserverList) => void) {
      this.callback = callback;
    }

    public observe(options: PerformanceObserverInit): void {
      const type = options.type ?? options.entryTypes?.[0];
      if (type) {
        this.entryType = type;
        callbacks.set(type, this.callback);
      }
    }

    public takeRecords(): PerformanceEntry[] {
      const entries = queuedRecords.get(this.entryType) ?? [];
      queuedRecords.delete(this.entryType);
      return entries;
    }

    public disconnect(): void {
      disconnect();
    }
  }

  vi.stubGlobal('PerformanceObserver', MockObserver);
  return {
    emit: (type, entries) => callbacks.get(type)?.({ getEntries: () => entries }),
    queue: (type, entries) => queuedRecords.set(type, entries),
    disconnect,
  };
}

describe('PerformancePlugin', () => {
  it('上报最终 LCP 与标准 CLS 最大 session window，并保留即时指标', () => {
    const events: EventInput[] = [];
    const navigationEntry = {
      entryType: 'navigation',
      startTime: 1,
      domainLookupStart: 0,
      domainLookupEnd: 2,
      connectStart: 2,
      connectEnd: 7,
      secureConnectionStart: 3,
      type: 'navigate',
    } as unknown as PerformanceEntry;
    vi.stubGlobal('performance', { getEntriesByType: () => [navigationEntry], now: () => 0 });
    const observer = installPerformanceObserverMock();
    const cleanup = new PerformancePlugin().apply(contextFor(events));

    observer.emit('paint', [
      { name: 'first-paint', startTime: 5, duration: 0 } as PerformanceEntry,
      { name: 'first-contentful-paint', startTime: 10, duration: 1 } as PerformanceEntry,
    ]);
    observer.emit('largest-contentful-paint', [
      { name: 'invalid', startTime: Number.NaN, duration: 0 } as PerformanceEntry,
      { name: 'first', startTime: 20, duration: 2 } as PerformanceEntry,
      { name: 'hero', startTime: 40, duration: 3 } as PerformanceEntry,
      { name: 'duplicate', startTime: 40, duration: 3 } as PerformanceEntry,
    ]);
    observer.emit('layout-shift', [
      { startTime: 100, value: 0.1, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 500, value: 0.2, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 800, value: 9, hadRecentInput: true } as unknown as PerformanceEntry,
      { startTime: 900, value: 'invalid', hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: Number.NaN, value: 0.2, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 2_000, value: 0.5, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 2_500, value: 0.1, hadRecentInput: false } as unknown as PerformanceEntry,
    ]);
    observer.emit('first-input', [
      { startTime: 45, duration: 1 } as PerformanceEntry,
      { startTime: 50, processingStart: 57, duration: 8 } as unknown as PerformanceEntry,
    ]);

    expect(events.map((item) => item.payload?.metric)).toEqual(['navigation_timing', 'fcp', 'fid']);
    expect(events[0]?.payload).toMatchObject({
      metric: 'navigation_timing',
      dns_ms: 2,
      tcp_ms: 1,
      ssl_ms: 4,
    });
    window.dispatchEvent(new Event('pagehide'));
    const lcp = events.find((event) => event.payload?.metric === 'lcp');
    const cls = events.find((event) => event.payload?.metric === 'cls');
    expect(lcp?.payload).toMatchObject({ value: 40, start_time: 40, is_final: true });
    expect(cls?.payload?.value).toBeCloseTo(0.6);

    const count = events.length;
    window.dispatchEvent(new Event('pagehide'));
    window.dispatchEvent(new Event('pageshow'));
    expect(events).toHaveLength(count);
    if (typeof cleanup === 'function') cleanup();
    expect(observer.disconnect).toHaveBeenCalledTimes(4);
  });

  it('cleanup 会提交尚未结束的 LCP/CLS，并保持幂等', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 0 });
    const observer = installPerformanceObserverMock();
    const cleanup = new PerformancePlugin().apply(contextFor(events));
    observer.emit('largest-contentful-paint', [{ startTime: 33, duration: 2 } as PerformanceEntry]);
    observer.emit('layout-shift', [
      { startTime: 40, value: 0.25, hadRecentInput: false } as unknown as PerformanceEntry,
    ]);

    expect(events).toHaveLength(0);
    cleanup?.();
    expect(events.find((event) => event.payload?.metric === 'lcp')?.payload?.value).toBe(33);
    expect(events.find((event) => event.payload?.metric === 'cls')?.payload?.value).toBe(0.25);
    expect(observer.disconnect).toHaveBeenCalledTimes(4);
    const count = events.length;
    cleanup?.();
    expect(events).toHaveLength(count);
  });

  it('页面多次进入后台时，仅在 CLS 累计值变化后提交新快照', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 0 });
    const observer = installPerformanceObserverMock();
    const cleanup = new PerformancePlugin().apply(contextFor(events));
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    const setVisibility = (value: 'visible' | 'hidden'): void => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value });
      document.dispatchEvent(new Event('visibilitychange'));
    };

    observer.emit('layout-shift', [
      { startTime: 100, value: 0.1, hadRecentInput: false } as unknown as PerformanceEntry,
    ]);
    setVisibility('hidden');
    setVisibility('visible');
    observer.emit('layout-shift', [
      { startTime: 500, value: 0.2, hadRecentInput: false } as unknown as PerformanceEntry,
    ]);
    setVisibility('hidden');
    setVisibility('hidden');

    const clsValues = events
      .filter((event) => event.payload?.metric === 'cls')
      .map((event) => event.payload?.value);
    expect(clsValues).toEqual([0.1, 0.30000000000000004]);
    cleanup?.();
    if (visibilityDescriptor) {
      Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
    } else {
      Reflect.deleteProperty(document, 'visibilityState');
    }
  });

  it('CLS 在恰好 1 秒 gap 或 5 秒窗口边界开启新 session window', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 0 });
    const observer = installPerformanceObserverMock();
    const cleanup = new PerformancePlugin().apply(contextFor(events));

    observer.emit('layout-shift', [
      { startTime: 0, value: 0.1, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 1_000, value: 0.2, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 10_000, value: 0.05, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 10_900, value: 0.05, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 11_800, value: 0.05, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 12_700, value: 0.05, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 13_600, value: 0.05, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 14_500, value: 0.04, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 15_000, value: 0.4, hadRecentInput: false } as unknown as PerformanceEntry,
    ]);
    window.dispatchEvent(new Event('pagehide'));

    expect(events.find((event) => event.payload?.metric === 'cls')?.payload?.value).toBe(0.4);
    cleanup?.();
  });

  it('bfcache 恢复用双帧耗时开启新指标周期，不等待新的 LCP entry', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 140 });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => {
      callback(140);
      return 1;
    });
    const observer = installPerformanceObserverMock();
    const cleanup = new PerformancePlugin().apply(contextFor(events));

    observer.emit('largest-contentful-paint', [{ startTime: 20, duration: 1 } as PerformanceEntry]);
    observer.emit('layout-shift', [
      { startTime: 30, value: 0.1, hadRecentInput: false } as unknown as PerformanceEntry,
    ]);
    window.dispatchEvent(new Event('pagehide'));
    const restored = persistedPageShow();
    Object.defineProperty(restored, 'timeStamp', { value: 100 });
    window.dispatchEvent(restored);
    observer.emit('largest-contentful-paint', [
      { startTime: 20, duration: 1 } as PerformanceEntry,
      { startTime: 120, duration: 1 } as PerformanceEntry,
    ]);
    observer.emit('layout-shift', [
      { startTime: 30, value: 0.1, hadRecentInput: false } as unknown as PerformanceEntry,
      { startTime: 130, value: 0.2, hadRecentInput: false } as unknown as PerformanceEntry,
    ]);
    window.dispatchEvent(new Event('pagehide'));

    const lcpEvents = events.filter((event) => event.payload?.metric === 'lcp');
    const clsEvents = events.filter((event) => event.payload?.metric === 'cls');
    expect(lcpEvents).toHaveLength(2);
    expect(lcpEvents[1]?.payload).toMatchObject({
      value: 40,
      navigation_type: 'bfcache_restore',
    });
    expect(clsEvents).toHaveLength(2);
    expect(clsEvents[1]?.payload?.value).toBeCloseTo(0.2);
    if (typeof cleanup === 'function') cleanup();
  });

  it('缺少 PerformanceObserver 时安全降级', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('PerformanceObserver', undefined);
    const cleanup = new PerformancePlugin().apply(contextFor(events));
    expect(events).toBeDefined();
    if (typeof cleanup === 'function') cleanup();
  });

  it('两种 observe 形式都失败时断开未登记的 Observer', () => {
    const disconnect = vi.fn();
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 0 });
    class BrokenObserver {
      public static supportedEntryTypes = ['paint'];

      public constructor(_callback: () => void) {}

      public observe(): void {
        throw new Error('unsupported');
      }

      public disconnect(): void {
        disconnect();
      }
    }
    vi.stubGlobal('PerformanceObserver', BrokenObserver);
    const cleanup = new PerformancePlugin().apply(contextFor([]));
    expect(disconnect).toHaveBeenCalledOnce();
    if (typeof cleanup === 'function') cleanup();
  });

  it('hidden 前先 drain 缓冲记录并只提交最终指标', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 0 });
    const observer = installPerformanceObserverMock();
    const cleanup = new PerformancePlugin().apply(contextFor(events));
    observer.queue('largest-contentful-paint', [
      { startTime: 88, duration: 2 } as PerformanceEntry,
    ]);
    observer.queue('layout-shift', [
      { startTime: 100, value: 0.25, hadRecentInput: false } as unknown as PerformanceEntry,
    ]);

    const descriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    const hidden = new Event('visibilitychange');
    Object.defineProperty(hidden, 'timeStamp', { value: 200 });
    window.document.dispatchEvent(hidden);
    if (descriptor) Object.defineProperty(document, 'visibilityState', descriptor);
    else Reflect.deleteProperty(document, 'visibilityState');

    expect(events.filter((event) => event.payload?.metric === 'lcp')).toHaveLength(1);
    expect(events.find((event) => event.payload?.metric === 'cls')?.payload?.value).toBe(0.25);
    window.dispatchEvent(new Event('pagehide'));
    expect(events.filter((event) => event.payload?.metric === 'lcp')).toHaveLength(1);
    if (typeof cleanup === 'function') cleanup();
  });

  it('只有真实首次交互会冻结 LCP，CLS 保留到页面结束再提交', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 0 });
    const observer = installPerformanceObserverMock();
    const cleanup = new PerformancePlugin().apply(contextFor(events));
    observer.emit('largest-contentful-paint', [{ startTime: 40, duration: 2 } as PerformanceEntry]);
    observer.emit('layout-shift', [
      { startTime: 50, value: 0.1, hadRecentInput: false } as unknown as PerformanceEntry,
    ]);

    window.dispatchEvent(new Event('click'));
    observer.emit('largest-contentful-paint', [{ startTime: 80, duration: 2 } as PerformanceEntry]);
    window.dispatchEvent(trustedEvent('keydown'));
    observer.emit('largest-contentful-paint', [
      { startTime: 120, duration: 2 } as PerformanceEntry,
    ]);
    expect(events.find((event) => event.payload?.metric === 'lcp')?.payload?.value).toBe(80);
    expect(events.some((event) => event.payload?.metric === 'cls')).toBe(false);

    window.dispatchEvent(new Event('pagehide'));
    expect(events.find((event) => event.payload?.metric === 'cls')?.payload?.value).toBe(0.1);
    if (typeof cleanup === 'function') cleanup();
  });

  it('能力列表只安装支持的指标，缺少 CLS 时不会伪造零值', () => {
    const events: EventInput[] = [];
    const callbacks = new Map<string, (list: ObserverList) => void>();
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 0 });
    class PaintOnlyObserver {
      public static supportedEntryTypes = ['paint'];

      public constructor(private readonly callback: (list: ObserverList) => void) {}

      public observe(options: PerformanceObserverInit): void {
        const type = options.type ?? options.entryTypes?.[0];
        if (type) callbacks.set(type, this.callback);
      }

      public takeRecords(): PerformanceEntry[] {
        return [];
      }

      public disconnect(): void {}
    }
    vi.stubGlobal('PerformanceObserver', PaintOnlyObserver);
    const cleanup = new PerformancePlugin().apply(contextFor(events));
    callbacks.get('paint')?.({
      getEntries: () => [
        { name: 'first-contentful-paint', startTime: 12, duration: 0 } as PerformanceEntry,
      ],
    });
    window.dispatchEvent(new Event('pagehide'));
    expect(events.map((event) => event.payload?.metric)).toEqual(['fcp']);
    if (typeof cleanup === 'function') cleanup();
  });

  it('旧 Observer 可回退到 entryTypes，异常导航字段与 report 都不会逃逸', () => {
    const observed: string[] = [];
    vi.stubGlobal('performance', {
      now: () => 0,
      getEntriesByType: vi
        .fn()
        .mockReturnValueOnce([
          {
            startTime: 1,
            domainLookupStart: 2,
            domainLookupEnd: 1,
            connectStart: 5,
            connectEnd: 2,
            secureConnectionStart: 0,
          } as unknown as PerformanceEntry,
        ])
        .mockImplementationOnce(() => {
          throw new Error('navigation unavailable');
        }),
    });
    class LegacyObserver {
      public static get supportedEntryTypes(): string[] {
        throw new Error('unsupported getter');
      }

      public constructor(private readonly callback: (list: ObserverList) => void) {}

      public observe(options: PerformanceObserverInit): void {
        if (options.type) throw new Error('type form unsupported');
        const type = options.entryTypes?.[0];
        if (type) {
          observed.push(type);
          this.callback({ getEntries: () => [] });
        }
      }

      public takeRecords(): PerformanceEntry[] {
        throw new Error('takeRecords unavailable');
      }

      public disconnect(): void {
        throw new Error('disconnect unavailable');
      }
    }
    vi.stubGlobal('PerformanceObserver', LegacyObserver);
    const cleanup = new PerformancePlugin().apply(contextWithThrowingReport());
    expect(observed).toEqual(['paint', 'largest-contentful-paint', 'layout-shift', 'first-input']);
    window.dispatchEvent(new MouseEvent('click'));
    window.dispatchEvent(new Event('pageshow'));
    expect(() => cleanup?.()).not.toThrow();
    expect(() => cleanup?.()).not.toThrow();
  });

  it('Observer 构造失败、无效 entry 与无效 navigation 集合均安全跳过', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('performance', {
      now: () => 0,
      getEntriesByType: () => ({ invalid: true }),
    });
    class ConstructorFailureObserver {
      public static supportedEntryTypes = [
        'paint',
        'largest-contentful-paint',
        'layout-shift',
        'first-input',
      ];

      public constructor() {
        throw new Error('observer unavailable');
      }
    }
    vi.stubGlobal('PerformanceObserver', ConstructorFailureObserver);
    const cleanup = new PerformancePlugin().apply(contextFor(events));
    window.dispatchEvent(new Event('pagehide'));
    expect(events).toHaveLength(0);
    if (typeof cleanup === 'function') cleanup();

    vi.stubGlobal('performance', undefined);
    const noPerformanceCleanup = new PerformancePlugin().apply(contextFor(events));
    expect(() => noPerformanceCleanup?.()).not.toThrow();
  });

  it('Observer 回调和清理边界异常不会影响页面', () => {
    let callback: ((list: ObserverList) => void) | undefined;
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 0 });
    class EdgeObserver {
      public static supportedEntryTypes = ['paint'];

      public constructor(receive: (list: ObserverList) => void) {
        callback = receive;
      }

      public observe(): void {}

      public takeRecords(): PerformanceEntry[] {
        return [];
      }

      public disconnect(): void {}
    }
    vi.stubGlobal('PerformanceObserver', EdgeObserver);
    const cleanup = new PerformancePlugin().apply(contextWithThrowingCleanup([]));
    expect(() =>
      callback?.({
        getEntries: () => {
          throw new Error('broken entry list');
        },
      }),
    ).not.toThrow();
    expect(() => cleanup?.()).not.toThrow();
  });

  it('长页面对去重 Set 限流，并处理缺失的 Navigation Timing 字段', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('performance', {
      now: () => 0,
      getEntriesByType: () => [
        {
          startTime: 1,
          domainLookupStart: 1,
          domainLookupEnd: 3,
          connectStart: undefined,
          connectEnd: undefined,
          secureConnectionStart: 0,
        } as unknown as PerformanceEntry,
        {
          startTime: 2,
          domainLookupStart: undefined,
          domainLookupEnd: undefined,
          connectStart: undefined,
          connectEnd: undefined,
          secureConnectionStart: 1,
        } as unknown as PerformanceEntry,
      ],
    });
    const observer = installPerformanceObserverMock();
    const cleanup = new PerformancePlugin().apply(contextFor(events));
    observer.emit(
      'largest-contentful-paint',
      Array.from(
        { length: 513 },
        (_, index) => ({ startTime: index + 1, duration: 0 }) as PerformanceEntry,
      ),
    );
    window.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('pagehide'));

    expect(events.find((event) => event.payload?.metric === 'lcp')?.payload?.value).toBe(513);
    expect(
      events.find((event) => event.payload?.metric === 'navigation_timing')?.payload,
    ).toMatchObject({ dns_ms: 2, tcp_ms: 0, ssl_ms: 0, navigation_type: 'unknown' });
    if (typeof cleanup === 'function') cleanup();
  });
});

describe('ActionPlugin', () => {
  it('点击默认不上传 id/class，只接受显式的安全业务标识并支持忽略', () => {
    const events: EventInput[] = [];
    const wrapper = document.createElement('div');
    const button = document.createElement('button');
    button.id = 'alice@example.com';
    button.className = 'user-13800138000';
    button.setAttribute('data-monitor-id', 'checkout');
    wrapper.append(button);
    document.body.append(wrapper);
    const cleanup = new ActionPlugin().apply(contextFor(events));

    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const click = events.find((event) => event.payload?.action_type === 'click');
    expect(click?.payload).not.toHaveProperty('target_id');
    expect(click?.payload).not.toHaveProperty('target_class');
    expect(click?.payload?.target_monitor_id).toBe('checkout');
    expect(click?.payload).not.toHaveProperty('text');

    button.setAttribute('data-monitor-id', 'alice@example.com');
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const unsafeIdentifierClick = events.filter(
      (event) => event.payload?.action_type === 'click',
    )[1];
    expect(unsafeIdentifierClick?.payload).not.toHaveProperty('target_monitor_id');

    wrapper.setAttribute('data-monitor-ignore', '');
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(events.filter((event) => event.payload?.action_type === 'click')).toHaveLength(2);
    if (typeof cleanup === 'function') cleanup();
  });

  it('同一对象支持多实例与任意 cleanup 顺序，关闭后无幽灵路由上报', () => {
    const firstEvents: EventInput[] = [];
    const secondEvents: EventInput[] = [];
    const originalPushState = history.pushState;
    const plugin = new ActionPlugin();
    const cleanupFirst = plugin.apply(contextFor(firstEvents));
    const cleanupSecond = plugin.apply(contextFor(secondEvents));

    history.pushState({}, '', '/first');
    if (typeof cleanupFirst === 'function') cleanupFirst();
    history.pushState({}, '', '/second');
    expect(firstEvents).toHaveLength(1);
    expect(secondEvents).toHaveLength(2);
    if (typeof cleanupSecond === 'function') cleanupSecond();
    expect(history.pushState).toBe(originalPushState);

    const cleanupExternal = plugin.apply(contextFor(firstEvents));
    const sdkWrapper = history.pushState;
    history.pushState = function externalWrapper(...args: Parameters<History['pushState']>): void {
      sdkWrapper.apply(history, args);
    };
    if (typeof cleanupExternal === 'function') cleanupExternal();
    history.pushState({}, '', '/external');
    expect(firstEvents).toHaveLength(1);
    history.pushState = originalPushState;
  });

  it('路由 URL 会脱敏 search 和 SPA hash query', () => {
    history.replaceState({}, '', '/?client_secret=search-secret#refresh_token=action-secret');
    const events: EventInput[] = [];
    const cleanup = new ActionPlugin().apply(contextFor(events));
    window.dispatchEvent(new Event('popstate'));
    expect(JSON.stringify(events)).not.toContain('action-secret');
    expect(JSON.stringify(events)).not.toContain('search-secret');
    expect(String(events[0]?.payload?.route_url)).toContain('%5BREDACTED%5D');
    if (typeof cleanup === 'function') cleanup();
  });

  it('采集 replace/pop/hash 路由与无元素点击，cleanup 后所有入口静默', () => {
    const events: EventInput[] = [];
    const cleanup = new ActionPlugin().apply(contextFor(events));
    history.replaceState({}, '', '/replace');
    window.dispatchEvent(new Event('popstate'));
    window.dispatchEvent(new Event('hashchange'));
    window.dispatchEvent(new MouseEvent('click'));

    expect(events.map((event) => event.payload?.navigation_type).filter(Boolean)).toEqual([
      'replace_state',
      'pop_state',
      'hash_change',
    ]);
    expect(events.at(-1)?.payload).toMatchObject({ action_type: 'click' });
    const count = events.length;
    expect(() => cleanup?.()).not.toThrow();
    expect(() => cleanup?.()).not.toThrow();
    window.dispatchEvent(new Event('popstate'));
    history.pushState({}, '', '/after-cleanup');
    expect(events).toHaveLength(count);
  });

  it('宿主 report、监听安装和清理异常均不影响 History 原行为', () => {
    const throwingCleanupEvents: EventInput[] = [];
    const cleanup = new ActionPlugin().apply(contextWithThrowingCleanup(throwingCleanupEvents));
    expect(() => cleanup?.()).not.toThrow();

    const context: PluginContext = {
      report: (input) => {
        throwingCleanupEvents.push(input);
        return { ok: true, value: undefined };
      },
      addListener: () => {
        throw new Error('listener unavailable');
      },
    };
    const historyOnlyCleanup = new ActionPlugin().apply(context);
    expect(() => history.pushState({}, '', '/history-only')).not.toThrow();
    expect(throwingCleanupEvents.at(-1)?.payload?.navigation_type).toBe('push_state');
    if (typeof historyOnlyCleanup === 'function') historyOnlyCleanup();

    const reportCleanup = new ActionPlugin().apply(contextWithThrowingReport());
    expect(() => history.replaceState({}, '', '/throwing-report')).not.toThrow();
    expect(() => window.dispatchEvent(new MouseEvent('click'))).not.toThrow();
    if (typeof reportCleanup === 'function') reportCleanup();
  });

  it('与 PVPlugin 共享 History 包装链，可按任意顺序移除', () => {
    const actionEvents: EventInput[] = [];
    const pvEvents: EventInput[] = [];
    const originalPushState = history.pushState;
    const actionCleanup = new ActionPlugin().apply(contextFor(actionEvents));
    const pvCleanup = new PVPlugin().apply(contextFor(pvEvents));

    history.pushState({}, '', '/both');
    expect(actionEvents).toHaveLength(1);
    expect(pvEvents).toHaveLength(2);
    if (typeof actionCleanup === 'function') actionCleanup();
    history.pushState({}, '', '/pv-only');
    expect(actionEvents).toHaveLength(1);
    expect(pvEvents).toHaveLength(3);
    if (typeof pvCleanup === 'function') pvCleanup();
    expect(history.pushState).toBe(originalPushState);
  });

  it('非浏览器和缺失 History 环境安全降级', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('history', undefined);
    const cleanup = new ActionPlugin().apply(contextFor(events));
    window.dispatchEvent(new MouseEvent('click'));
    expect(events).toHaveLength(1);
    if (typeof cleanup === 'function') cleanup();

    vi.stubGlobal('window', undefined);
    const noop = new ActionPlugin().apply(contextFor(events));
    expect(() => noop?.()).not.toThrow();
  });

  it('URL API 和元素属性异常时继续上报脱敏摘要', () => {
    history.replaceState({}, '', '/route?client_secret=action-fallback-secret');
    const events: EventInput[] = [];
    const target = {
      tagName: 'BUTTON',
      id: {
        [Symbol.toPrimitive]: () => {
          throw new Error('invalid id');
        },
      },
      className: 'primary',
      parentElement: null,
      getAttribute: () => {
        throw new Error('attribute unavailable');
      },
      hasAttribute: () => {
        throw new Error('attribute unavailable');
      },
    };
    const clickListeners: EventListener[] = [];
    const context: PluginContext = {
      report: (input) => {
        events.push(input);
        return { ok: true, value: undefined };
      },
      addListener: (_eventTarget, type, listener) => {
        if (type === 'click' && typeof listener === 'function') clickListeners.push(listener);
        return (): void => undefined;
      },
    };
    const cleanup = new ActionPlugin().apply(context);
    vi.stubGlobal(
      'URL',
      class BrokenUrl {
        public constructor() {
          throw new Error('URL unavailable');
        }
      },
    );
    clickListeners[0]?.({ target } as unknown as Event);
    clickListeners[0]?.({
      target: {
        tagName: 'A',
        id: '',
        className: '',
        parentElement: null,
      },
    } as unknown as Event);
    clickListeners[0]?.({
      target: {
        tagName: 'DIV',
        get parentElement() {
          throw new Error('broken tree');
        },
      },
    } as unknown as Event);

    expect(JSON.stringify(events)).not.toContain('action-fallback-secret');
    expect(events[0]?.payload?.target_tag).toBe('button');
    expect(events[0]?.payload).not.toHaveProperty('target_id');
    if (typeof cleanup === 'function') cleanup();
  });

  it('History 属性不可读写或不是函数时保留点击与原生路由监听', () => {
    const events: EventInput[] = [];
    let rejectReads = false;
    const fakeHistory = new Proxy(
      {
        pushState: (): void => undefined,
        replaceState: (): void => undefined,
      },
      {
        get: (target, key, receiver) => {
          if (rejectReads) throw new Error('history unreadable');
          return Reflect.get(target, key, receiver);
        },
      },
    );
    vi.stubGlobal('history', fakeHistory);
    const cleanup = new ActionPlugin().apply(contextFor(events));
    const wrappedPushState = fakeHistory.pushState;
    Reflect.deleteProperty(wrappedPushState, Symbol.for('jasw.tracker.history.next'));
    fakeHistory.pushState();
    rejectReads = true;
    expect(() => cleanup?.()).not.toThrow();

    const unreadableCleanup = new ActionPlugin().apply(contextFor(events));
    rejectReads = false;
    if (typeof unreadableCleanup === 'function') unreadableCleanup();

    vi.stubGlobal('history', { pushState: null, replaceState: null });
    const nonFunctionCleanup = new ActionPlugin().apply(contextFor(events));
    window.dispatchEvent(new Event('popstate'));
    expect(events.at(-1)?.payload?.navigation_type).toBe('pop_state');
    if (typeof nonFunctionCleanup === 'function') nonFunctionCleanup();

    vi.stubGlobal(
      'history',
      new Proxy(fakeHistory, {
        set: () => {
          throw new Error('history read-only');
        },
      }),
    );
    rejectReads = false;
    const readOnlyCleanup = new ActionPlugin().apply(contextFor(events));
    expect(() => readOnlyCleanup?.()).not.toThrow();

    const leakedListeners: EventListener[] = [];
    const leakedContext: PluginContext = {
      report: (input) => {
        events.push(input);
        return { ok: true, value: undefined };
      },
      addListener: (_target, _type, listener) => {
        if (typeof listener === 'function') leakedListeners.push(listener);
        return (): void => undefined;
      },
    };
    const leakedCleanup = new ActionPlugin().apply(leakedContext);
    const count = events.length;
    if (typeof leakedCleanup === 'function') leakedCleanup();
    for (const listener of leakedListeners) listener({ target: null } as unknown as Event);
    expect(events).toHaveLength(count);
  });
});

describe('PVPlugin', () => {
  it('直达访问保留空 referrer，不把当前页误记为来源页', () => {
    const referrer = vi.spyOn(document, 'referrer', 'get').mockReturnValue('');
    const events: EventInput[] = [];

    const cleanup = new PVPlugin().apply(contextFor(events));

    expect(events[0]?.payload?.referrer).toBe('');
    cleanup?.();
    referrer.mockRestore();
  });

  it('记录首次和 SPA PV，bfcache 同 URL 恢复也产生新 PV', () => {
    const events: EventInput[] = [];
    const originalPushState = history.pushState;
    const cleanup = new PVPlugin().apply(contextFor(events));
    history.pushState({}, '', '/next');
    window.dispatchEvent(persistedPageShow());

    const pvEvents = events.filter((event) => event.event_type === 'pv');
    expect(pvEvents).toHaveLength(3);
    expect(pvEvents[2]?.payload?.navigation_type).toBe('bfcache_restore');
    if (typeof cleanup === 'function') cleanup();
    expect(history.pushState).toBe(originalPushState);
  });

  it('同一插件对象可复用，关闭一个实例不影响另一个实例', () => {
    const firstEvents: EventInput[] = [];
    const secondEvents: EventInput[] = [];
    const originalPushState = history.pushState;
    const plugin = new PVPlugin();
    const cleanupFirst = plugin.apply(contextFor(firstEvents));
    const cleanupSecond = plugin.apply(contextFor(secondEvents));
    if (typeof cleanupFirst === 'function') cleanupFirst();
    history.pushState({}, '', '/still-active');

    expect(firstEvents).toHaveLength(1);
    expect(secondEvents).toHaveLength(2);
    if (typeof cleanupSecond === 'function') cleanupSecond();
    expect(history.pushState).toBe(originalPushState);
  });

  it('初始 PV 会脱敏 hash query 中的 token', () => {
    history.replaceState({}, '', '/?auth_token=pv-search-secret#/callback?client_secret=pv-secret');
    const events: EventInput[] = [];
    const cleanup = new PVPlugin().apply(contextFor(events));
    expect(JSON.stringify(events)).not.toContain('pv-secret');
    expect(JSON.stringify(events)).not.toContain('pv-search-secret');
    expect(String(events[0]?.payload?.page_url)).toContain('%5BREDACTED%5D');
    if (typeof cleanup === 'function') cleanup();
  });

  it('普通路由按 URL 去重，并采集 replace/pop/hash 变化', () => {
    const events: EventInput[] = [];
    const cleanup = new PVPlugin().apply(contextFor(events));
    window.dispatchEvent(new Event('popstate'));
    history.replaceState({}, '', '/replace');
    window.dispatchEvent(new Event('popstate'));
    history.replaceState({}, '', '/replace#next');
    window.dispatchEvent(new Event('hashchange'));

    expect(events.map((event) => event.payload?.navigation_type)).toEqual([
      'initial',
      'replace_state',
      'replace_state',
    ]);
    if (typeof cleanup === 'function') cleanup();
  });

  it('外部 History 包装器保留时，cleanup 通过 active 标记阻止幽灵 PV', () => {
    const events: EventInput[] = [];
    const originalPushState = history.pushState;
    const cleanup = new PVPlugin().apply(contextFor(events));
    const sdkWrapper = history.pushState;
    history.pushState = function externalWrapper(...args: Parameters<History['pushState']>): void {
      sdkWrapper.apply(history, args);
    };
    if (typeof cleanup === 'function') cleanup();
    history.pushState({}, '', '/external-pv');
    expect(events).toHaveLength(1);
    history.pushState = originalPushState;
  });

  it('宿主 report、监听安装和 cleanup 异常都不会阻断路由', () => {
    const events: EventInput[] = [];
    const throwingCleanup = new PVPlugin().apply(contextWithThrowingCleanup(events));
    expect(() => throwingCleanup?.()).not.toThrow();

    const listenerFailure: PluginContext = {
      report: (input) => {
        events.push(input);
        return { ok: true, value: undefined };
      },
      addListener: () => {
        throw new Error('listener unavailable');
      },
    };
    const historyCleanup = new PVPlugin().apply(listenerFailure);
    history.pushState({}, '', '/pv-history-only');
    expect(events.at(-1)?.payload?.navigation_type).toBe('push_state');
    if (typeof historyCleanup === 'function') historyCleanup();

    const reportCleanup = new PVPlugin().apply(contextWithThrowingReport());
    expect(() => history.replaceState({}, '', '/pv-report-error')).not.toThrow();
    if (typeof reportCleanup === 'function') reportCleanup();
  });

  it('非浏览器和缺失 History 环境安全降级', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('history', undefined);
    const cleanup = new PVPlugin().apply(contextFor(events));
    expect(events).toHaveLength(1);
    if (typeof cleanup === 'function') cleanup();

    vi.stubGlobal('window', undefined);
    const noop = new PVPlugin().apply(contextFor(events));
    expect(() => noop?.()).not.toThrow();
  });

  it('URL API 异常时仍对初始 PV 做文本脱敏', () => {
    history.replaceState({}, '', '/callback?refresh_token=pv-fallback-secret');
    vi.stubGlobal(
      'URL',
      class BrokenUrl {
        public constructor() {
          throw new Error('URL unavailable');
        }
      },
    );
    const events: EventInput[] = [];
    const cleanup = new PVPlugin().apply(contextFor(events));
    expect(JSON.stringify(events)).not.toContain('pv-fallback-secret');
    if (typeof cleanup === 'function') cleanup();
  });

  it('History 属性不可读写或不是函数时仍保留首次 PV', () => {
    const events: EventInput[] = [];
    let rejectReads = false;
    const fakeHistory = new Proxy(
      {
        pushState: (): void => undefined,
        replaceState: (): void => undefined,
      },
      {
        get: (target, key, receiver) => {
          if (rejectReads) throw new Error('history unreadable');
          return Reflect.get(target, key, receiver);
        },
      },
    );
    vi.stubGlobal('history', fakeHistory);
    const cleanup = new PVPlugin().apply(contextFor(events));
    const wrappedPushState = fakeHistory.pushState;
    Reflect.deleteProperty(wrappedPushState, Symbol.for('jasw.tracker.history.next'));
    fakeHistory.pushState();
    rejectReads = true;
    expect(() => cleanup?.()).not.toThrow();

    const unreadableCleanup = new PVPlugin().apply(contextFor(events));
    rejectReads = false;
    if (typeof unreadableCleanup === 'function') unreadableCleanup();

    vi.stubGlobal('history', { pushState: null, replaceState: null });
    const countBeforeNonFunction = events.length;
    const nonFunctionCleanup = new PVPlugin().apply(contextFor(events));
    expect(events).toHaveLength(countBeforeNonFunction + 1);
    if (typeof nonFunctionCleanup === 'function') nonFunctionCleanup();

    rejectReads = false;
    vi.stubGlobal(
      'history',
      new Proxy(fakeHistory, {
        set: () => {
          throw new Error('history read-only');
        },
      }),
    );
    const readOnlyCleanup = new PVPlugin().apply(contextFor(events));
    expect(() => readOnlyCleanup?.()).not.toThrow();

    const leakedListeners: EventListener[] = [];
    const leakedContext: PluginContext = {
      report: (input) => {
        events.push(input);
        return { ok: true, value: undefined };
      },
      addListener: (_target, _type, listener) => {
        if (typeof listener === 'function') leakedListeners.push(listener);
        return (): void => undefined;
      },
    };
    const leakedCleanup = new PVPlugin().apply(leakedContext);
    const count = events.length;
    if (typeof leakedCleanup === 'function') leakedCleanup();
    for (const listener of leakedListeners) listener(persistedPageShow());
    expect(events).toHaveLength(count);
  });

  it('document 不可用时 referrer 使用空字符串', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('document', undefined);
    const cleanup = new PVPlugin().apply(contextFor(events));
    expect(events[0]?.payload?.referrer).toBe('');
    if (typeof cleanup === 'function') cleanup();
  });
});
