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

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('ErrorPlugin', () => {
  it('捕获 onerror 与 unhandledrejection，并恢复原处理器', () => {
    const events: EventInput[] = [];
    const previous = vi.fn(() => false);
    window.onerror = previous;
    const plugin = new ErrorPlugin();
    const cleanup = plugin.apply(contextFor(events));
    expect(typeof cleanup).toBe('function');
    window.onerror?.('boom', 'https://example.test/app.js?token=secret', 3, 4, new Error('boom'));
    const rejection = new Event('unhandledrejection');
    Object.defineProperty(rejection, 'reason', { configurable: true, value: new Error('reject') });
    window.dispatchEvent(rejection);
    expect(events.map((item) => item.event_type)).toEqual(['error', 'error']);
    expect(events[0]?.payload?.source).toContain('token=%5BREDACTED%5D');
    expect(previous).toHaveBeenCalledOnce();
    if (typeof cleanup === 'function') cleanup();
    expect(window.onerror).toBe(previous);
  });

  it('任意 rejection reason 都能得到可读的兜底消息', () => {
    const events: EventInput[] = [];
    const cleanup = new ErrorPlugin().apply(contextFor(events));
    const rejection = new Event('unhandledrejection');
    Object.defineProperty(rejection, 'reason', { configurable: true, value: [] });
    window.dispatchEvent(rejection);
    expect(events[0]?.payload?.message).toBe('[unknown error]');
    if (typeof cleanup === 'function') cleanup();
  });
});

describe('PerformancePlugin', () => {
  it('采集 Web Vitals 与 Navigation Timing，并按 startTime 去重', () => {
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
    vi.stubGlobal('performance', {
      getEntriesByType: () => [navigationEntry],
      now: () => 0,
    });
    class MockObserver {
      static supportedEntryTypes = [
        'paint',
        'largest-contentful-paint',
        'layout-shift',
        'first-input',
      ];
      private readonly callback: (list: { getEntries: () => PerformanceEntry[] }) => void;

      constructor(callback: (list: { getEntries: () => PerformanceEntry[] }) => void) {
        this.callback = callback;
      }

      observe(options: PerformanceObserverInit): void {
        const entries: PerformanceEntry[] =
          options.type === 'paint'
            ? [{ name: 'first-contentful-paint', startTime: 10, duration: 1 } as PerformanceEntry]
            : options.type === 'largest-contentful-paint'
              ? [{ name: 'hero', startTime: 20, duration: 2 } as PerformanceEntry]
              : options.type === 'layout-shift'
                ? [
                    {
                      startTime: 30,
                      value: 0.1,
                      hadRecentInput: false,
                    } as unknown as PerformanceEntry,
                  ]
                : [
                    {
                      startTime: 40,
                      processingStart: 45,
                      duration: 5,
                    } as unknown as PerformanceEntry,
                  ];
        this.callback({ getEntries: () => entries });
      }

      disconnect(): void {
        // mock observer
      }
    }
    vi.stubGlobal('PerformanceObserver', MockObserver);
    const plugin = new PerformancePlugin();
    const cleanup = plugin.apply(contextFor(events));
    expect(events.map((item) => item.payload?.metric)).toEqual([
      'navigation_timing',
      'fcp',
      'lcp',
      'cls',
      'fid',
    ]);
    const count = events.length;
    window.dispatchEvent(new Event('pageshow'));
    expect(events).toHaveLength(count);
    if (typeof cleanup === 'function') cleanup();
  });

  it('缺少 PerformanceObserver 时安全停用性能采集', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('PerformanceObserver', undefined);
    const cleanup = new PerformancePlugin().apply(contextFor(events));
    expect(events).toBeDefined();
    if (typeof cleanup === 'function') cleanup();
  });

  it('两种 observe 形式都失败时会断开未登记的 Observer', () => {
    const disconnect = vi.fn();
    vi.stubGlobal('performance', { getEntriesByType: () => [] });
    class BrokenObserver {
      static supportedEntryTypes = ['paint'];

      constructor(_callback: () => void) {}

      observe(): void {
        throw new Error('unsupported');
      }

      disconnect(): void {
        disconnect();
      }
    }
    vi.stubGlobal('PerformanceObserver', BrokenObserver);

    const cleanup = new PerformancePlugin().apply(contextFor([]));
    expect(disconnect).toHaveBeenCalledOnce();
    if (typeof cleanup === 'function') cleanup();
  });
});

describe('ActionPlugin and PVPlugin', () => {
  it('采集点击、路由与 PV，并在 cleanup 后恢复 history', () => {
    const events: EventInput[] = [];
    const originalPushState = history.pushState;
    const button = document.createElement('button');
    button.id = 'buy';
    button.className = 'primary';
    document.body.append(button);
    const action = new ActionPlugin();
    const pv = new PVPlugin();
    const actionCleanup = action.apply(contextFor(events));
    const pvCleanup = pv.apply(contextFor(events));
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    history.pushState({}, '', '/next');
    expect(events.some((item) => item.event_type === 'action')).toBe(true);
    expect(events.some((item) => item.event_type === 'pv')).toBe(true);
    if (typeof actionCleanup === 'function') actionCleanup();
    if (typeof pvCleanup === 'function') pvCleanup();
    expect(history.pushState).toBe(originalPushState);
  });
});
