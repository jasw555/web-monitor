import { afterEach, describe, expect, it, vi } from 'vitest';
import { ActionPlugin } from '../../plugin-action/src';
import { ErrorPlugin } from '../../plugin-error/src';
import { PerformancePlugin } from '../../plugin-performance/src';
import { filterUrl, observeHistory, redactUrlText } from '../../utils/src';
import type { EventInput, PluginContext } from '../../core/src/types';

const cleanups: Array<() => void> = [];

function contextFor(events: EventInput[]): PluginContext {
  return {
    report(input: EventInput) {
      events.push(input);
      return { ok: true, value: undefined };
    },
    addListener(target, type, listener, options) {
      target.addEventListener(type, listener, options);
      return () => target.removeEventListener(type, listener, options);
    },
  };
}

function keep(cleanup: void | (() => void)): void {
  if (cleanup) cleanups.push(cleanup);
}

function eventAt(type: string, timeStamp: number, persisted = false): Event {
  const event = new Event(type);
  Object.defineProperties(event, {
    timeStamp: { value: timeStamp },
    persisted: { value: persisted },
  });
  return event;
}

interface VitalEntry extends PerformanceEntry {
  readonly interactionId?: number;
  readonly processingStart?: number;
  readonly value?: number;
  readonly hadRecentInput?: boolean;
}

function entry(startTime: number, duration: number, interactionId = 1, name = 'click'): VitalEntry {
  return { name, entryType: 'event', startTime, duration, interactionId, toJSON: () => ({}) };
}

function observerMock(
  types = ['event', 'first-input', 'paint', 'largest-contentful-paint', 'layout-shift'],
): {
  emit: (type: string, entries: PerformanceEntry[]) => void;
  queue: (type: string, entries: PerformanceEntry[]) => void;
  installed: Map<string, { readonly disconnect: ReturnType<typeof vi.fn> }>;
} {
  const installed = new Map<string, MockObserver>();
  class MockObserver implements PerformanceObserver {
    public static supportedEntryTypes = types;
    public readonly disconnect = vi.fn();
    private pending: PerformanceEntry[] = [];
    public constructor(private readonly callback: PerformanceObserverCallback) {}
    public observe(options: PerformanceObserverInit): void {
      if (options.type) installed.set(options.type, this);
    }
    public takeRecords(): PerformanceEntry[] {
      const entries = this.pending;
      this.pending = [];
      return entries;
    }
    public queue(entries: PerformanceEntry[]): void {
      this.pending.push(...entries);
    }
    public emit(entries: PerformanceEntry[]): void {
      this.callback(
        {
          getEntries: () => entries,
          getEntriesByName: (name) => entries.filter((item) => item.name === name),
          getEntriesByType: (type) => entries.filter((item) => item.entryType === type),
        },
        this,
      );
    }
  }
  vi.stubGlobal('PerformanceObserver', MockObserver);
  return {
    emit: (type, entries) => installed.get(type)?.emit(entries),
    queue: (type, entries) => installed.get(type)?.queue(entries),
    installed,
  };
}

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
  window.onerror = null;
});

describe('共享 URL 和 History 协议', () => {
  it('相对 URL 使用显式 base，敏感 search/hash 参数和非法编码均安全处理', () => {
    expect(
      filterUrl('../asset.js?token=private#access_token=fragment', 'https://app.test/a/'),
    ).toBe('https://app.test/asset.js?token=%5BREDACTED%5D#access_token=%5BREDACTED%5D');
    vi.stubGlobal(
      'URL',
      class UnavailableUrl {
        public constructor() {
          throw new Error('unavailable');
        }
      },
    );
    const result = filterUrl(
      '/asset?%74oken=private&%E0%A4%A=value#/?secret=hidden',
      'https://app.test/',
    );
    expect(result).toBe('/asset?%74oken=%5BREDACTED%5D&%E0%A4%A=value#/?secret=%5BREDACTED%5D');
    expect(filterUrl('', 'https://app.test/')).toBe('');
  });

  it('堆栈文本脱敏保留括号和非敏感参数，不把整段堆栈解析成 URL', () => {
    expect(redactUrlText('at (https://cdn.test/a.js?%74oken=private&v=1)\nnext')).toBe(
      'at (https://cdn.test/a.js?%74oken=[REDACTED]&v=1)\nnext',
    );
    expect(redactUrlText('bad?%E0%A4%A=value&password=private')).toBe(
      'bad?%E0%A4%A=value&password=[REDACTED]',
    );
  });

  it('共享 History 包装保留原生调用的 this，回调失败不影响调用', () => {
    const original = vi.fn((): void => undefined);
    const fakeHistory = { pushState: original, replaceState: original };
    vi.stubGlobal('history', fakeHistory);
    const cleanup = observeHistory(() => {
      throw new Error('monitor failed');
    });
    const receiver = { label: 'custom receiver' };
    expect(() => Reflect.apply(fakeHistory.pushState, receiver, [{}, '', '/next'])).not.toThrow();
    expect(original.mock.contexts[0]).toBe(receiver);
    cleanup();
    expect(fakeHistory.pushState).toBe(original);
    expect(fakeHistory.replaceState).toBe(original);
  });

  it('原生 History 抛错时保留原异常，并且不广播未发生的导航', () => {
    const failure = new Error('SecurityError');
    const original = (): void => {
      throw failure;
    };
    vi.stubGlobal('history', { pushState: original, replaceState: original });
    const changed = vi.fn();
    keep(observeHistory(changed));
    expect(() => history.pushState({}, '', 'https://other.test/')).toThrow(failure);
    expect(changed).not.toHaveBeenCalled();
  });
});

describe('插件缺陷回归', () => {
  it('业务覆盖 onerror 后仍通过原生事件采集，且保留业务 handler', () => {
    const events: EventInput[] = [];
    keep(new ErrorPlugin().apply(contextFor(events)));
    const handler = vi.fn(() => true);
    window.onerror = handler;
    window.dispatchEvent(
      new ErrorEvent('error', { message: 'after override', error: new Error('after override') }),
    );
    expect(events).toHaveLength(1);
    expect(window.onerror).toBe(handler);
  });

  it('外部 handler 包装链与插件多轮重建不导致重复分发', () => {
    const first: EventInput[] = [];
    const next: EventInput[] = [];
    const handler = vi.fn(() => false);
    window.onerror = handler;
    const cleanup = new ErrorPlugin().apply(contextFor(first));
    const retained = window.onerror;
    window.onerror = (...args) => retained?.(...args) ?? false;
    cleanup?.();
    keep(new ErrorPlugin().apply(contextFor(next)));
    window.dispatchEvent(new ErrorEvent('error', { message: 'one event' }));
    expect(first).toHaveLength(0);
    expect(next).toHaveLength(1);
  });

  it('二十层祖先忽略标记仍阻止点击采集', () => {
    const events: EventInput[] = [];
    const ignored = document.createElement('section');
    ignored.setAttribute('data-monitor-ignore', '');
    let deepest: HTMLElement = ignored;
    for (let depth = 0; depth < 20; depth += 1) {
      const child = document.createElement('span');
      deepest.append(child);
      deepest = child;
    }
    document.body.append(ignored);
    keep(new ActionPlugin().apply(contextFor(events)));
    deepest.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(events).toHaveLength(0);
  });

  it('开放 Shadow DOM 内部的忽略标记通过 composedPath 生效', () => {
    const events: EventInput[] = [];
    const host = document.createElement('div');
    const shadow = host.attachShadow({ mode: 'open' });
    const ignored = document.createElement('button');
    ignored.setAttribute('data-monitor-ignore', '');
    shadow.append(ignored);
    document.body.append(host);
    keep(new ActionPlugin().apply(contextFor(events)));
    ignored.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    expect(events).toHaveLength(0);
    ignored.removeAttribute('data-monitor-ignore');
    ignored.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    expect(events).toHaveLength(1);
  });
});

describe('INP 指标', () => {
  it('同一交互按最长事件聚合，并使用包含快交互的原生总数选择 p98', () => {
    const events: EventInput[] = [];
    let count = 49;
    vi.stubGlobal('performance', {
      getEntriesByType: () => [],
      now: () => 1000,
      get interactionCount() {
        return count;
      },
    });
    const observer = observerMock();
    keep(new PerformancePlugin().apply(contextFor(events)));
    observer.emit('event', [entry(10, 100, 1), entry(12, 500, 1), entry(20, 200, 8)]);
    window.dispatchEvent(eventAt('pagehide', 900));
    expect(events.filter((item) => item.payload?.metric === 'inp').at(-1)?.payload).toMatchObject({
      value: 500,
      interaction_count: 49,
    });
    count = 50;
    window.dispatchEvent(eventAt('pagehide', 1000));
    expect(events.filter((item) => item.payload?.metric === 'inp').at(-1)?.payload).toMatchObject({
      value: 200,
      interaction_count: 50,
    });
    window.dispatchEvent(eventAt('pagehide', 1100));
    expect(events.filter((item) => item.payload?.metric === 'inp')).toHaveLength(2);
  });

  it('隐藏和主动关闭前 drain 队列，零 interactionId 不参与 INP', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('performance', {
      getEntriesByType: () => [],
      now: () => 1000,
      interactionCount: 1,
    });
    const observer = observerMock();
    const cleanup = new PerformancePlugin().apply(contextFor(events));
    observer.queue('event', [entry(20, 999, 0), entry(30, 80, 7)]);
    cleanup?.();
    expect(events.find((item) => item.payload?.metric === 'inp')?.payload?.value).toBe(80);
    for (const instance of observer.installed.values())
      expect(instance.disconnect).toHaveBeenCalledOnce();
    cleanup?.();
    expect(events.filter((item) => item.payload?.metric === 'inp')).toHaveLength(1);
  });

  it('缺少原生总数时保留 FID，但不把慢交互数当成 INP 分母', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 1000 });
    const observer = observerMock();
    keep(new PerformancePlugin().apply(contextFor(events)));
    const firstInput: VitalEntry = { ...entry(10, 80), processingStart: 35 };
    observer.emit('first-input', [firstInput]);
    window.dispatchEvent(eventAt('pagehide', 900));
    expect(observer.installed.has('event')).toBe(false);
    expect(events.find((item) => item.payload?.metric === 'fid')?.payload?.value).toBe(25);
    expect(events.some((item) => item.payload?.metric === 'inp')).toBe(false);
  });

  it('bfcache 恢复重置分母与候选，丢弃恢复前的缓冲交互', () => {
    const events: EventInput[] = [];
    let count = 100;
    vi.stubGlobal('performance', {
      getEntriesByType: () => [],
      now: () => 1100,
      get interactionCount() {
        return count;
      },
    });
    vi.stubGlobal('requestAnimationFrame', undefined);
    const observer = observerMock();
    keep(new PerformancePlugin().apply(contextFor(events)));
    observer.emit('event', [entry(10, 700)]);
    window.dispatchEvent(eventAt('pagehide', 900));
    window.dispatchEvent(eventAt('pageshow', 1000, true));
    count = 101;
    observer.emit('event', [entry(20, 900, 8), entry(1050, 150, 15)]);
    window.dispatchEvent(eventAt('pagehide', 1100));
    expect(events.filter((item) => item.payload?.metric === 'inp').at(-1)?.payload).toMatchObject({
      value: 150,
      interaction_count: 1,
      navigation_type: 'bfcache_restore',
    });
  });

  it('无 Event Timing 支持或交互总数无效时跳过 INP', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('performance', {
      getEntriesByType: () => [],
      now: () => 100,
      interactionCount: Number.NaN,
    });
    const observer = observerMock(['first-input']);
    keep(new PerformancePlugin().apply(contextFor(events)));
    observer.emit('first-input', [entry(10, 80)]);
    window.dispatchEvent(eventAt('pagehide', 100));
    expect(events.some((item) => item.payload?.metric === 'inp')).toBe(false);
  });
});

describe('性能页面生命周期', () => {
  it('延迟安装时使用浏览器可见性记录排除首次隐藏之后的绘制', () => {
    const events: EventInput[] = [];
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.stubGlobal('performance', {
      getEntriesByType: (type: string) =>
        type === 'visibility-state' ? [entry(50, 0, 0, 'hidden')] : [],
      now: () => 100,
    });
    const observer = observerMock();
    keep(new PerformancePlugin().apply(contextFor(events)));
    observer.emit('paint', [entry(80, 0, 0, 'first-contentful-paint')]);
    observer.emit('largest-contentful-paint', [entry(90, 0)]);
    window.dispatchEvent(eventAt('pagehide', 100));
    expect(
      events.filter((item) => ['fcp', 'lcp'].includes(String(item.payload?.metric))),
    ).toHaveLength(0);
  });

  it('初始隐藏页不采集 FCP/LCP', () => {
    const events: EventInput[] = [];
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 100 });
    const observer = observerMock();
    keep(new PerformancePlugin().apply(contextFor(events)));
    observer.emit('paint', [entry(20, 0, 0, 'first-contentful-paint')]);
    observer.emit('largest-contentful-paint', [entry(50, 0)]);
    window.dispatchEvent(eventAt('pagehide', 100));
    expect(
      events.filter((item) => ['fcp', 'lcp'].includes(String(item.payload?.metric))),
    ).toHaveLength(0);
  });

  it('预渲染等待激活，并从 FCP/LCP 中扣除 activationStart', () => {
    const events: EventInput[] = [];
    const original = Object.getOwnPropertyDescriptor(document, 'prerendering');
    Object.defineProperty(document, 'prerendering', { configurable: true, value: true });
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.stubGlobal('performance', {
      getEntriesByType: () => [{ activationStart: 100 }],
      now: () => 300,
    });
    const observer = observerMock();
    keep(new PerformancePlugin().apply(contextFor(events)));
    expect(observer.installed.size).toBe(0);
    document.dispatchEvent(new Event('prerenderingchange'));
    observer.emit('paint', [entry(120, 0, 0, 'first-contentful-paint')]);
    observer.emit('largest-contentful-paint', [entry(150, 0)]);
    window.dispatchEvent(eventAt('pagehide', 300));
    expect(events.find((item) => item.payload?.metric === 'fcp')?.payload?.value).toBe(20);
    expect(events.find((item) => item.payload?.metric === 'lcp')?.payload?.value).toBe(50);
    if (original) Object.defineProperty(document, 'prerendering', original);
    else Reflect.deleteProperty(document, 'prerendering');
  });

  it('关闭实例取消恢复绘制任务，回调不会向关闭实例上报', () => {
    const events: EventInput[] = [];
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 150 });
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => {
      frames.push(callback);
      return frames.length;
    });
    const cancel = vi.fn();
    vi.stubGlobal('cancelAnimationFrame', cancel);
    observerMock();
    const cleanup = new PerformancePlugin().apply(contextFor(events));
    window.dispatchEvent(eventAt('pageshow', 100, true));
    cleanup?.();
    const count = events.length;
    frames[0]?.(120);
    expect(cancel).toHaveBeenCalledWith(1);
    expect(events).toHaveLength(count);
  });

  it.each(['click', 'keydown'])('恢复后首帧前的可信 %s 不提前冻结双帧 LCP', (type) => {
    const events: EventInput[] = [];
    const frames: FrameRequestCallback[] = [];
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.stubGlobal('performance', { getEntriesByType: () => [], now: () => 150 });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback): number => {
      frames.push(callback);
      return frames.length;
    });
    const observer = observerMock();
    keep(new PerformancePlugin().apply(contextFor(events)));
    observer.emit('largest-contentful-paint', [entry(40, 0)]);
    window.dispatchEvent(eventAt('pagehide', 80));
    window.dispatchEvent(eventAt('pageshow', 100, true));
    const interaction = eventAt(type, 105);
    Object.defineProperty(interaction, 'isTrusted', { value: true });
    window.dispatchEvent(interaction);
    frames[0]?.(116);
    frames[1]?.(132);
    expect(events.filter((item) => item.payload?.metric === 'lcp')).toHaveLength(2);
    expect(events.filter((item) => item.payload?.metric === 'lcp').at(-1)?.payload).toMatchObject({
      value: 50,
      navigation_type: 'bfcache_restore',
    });
    expect(events.find((item) => item.payload?.metric === 'fcp')?.payload?.value).toBe(50);
  });
});
