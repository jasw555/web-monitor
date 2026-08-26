import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTracker, Tracker } from '../../core/src/index';
import type { PluginContext, TrackerConfig, TrackerPlugin } from '../../core/src/types';

function config(overrides: Partial<Parameters<Tracker['init']>[0]> = {}) {
  return {
    appId: 'test-app',
    reportUrl: 'https://collector.test/events',
    sampleRate: 1,
    ...overrides,
  };
}

function successfulFetch(body?: (value: string) => void): typeof fetch {
  return vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof init?.body === 'string') body?.(init.body);
    return new Response(null, { status: 204 });
  }) as unknown as typeof fetch;
}

describe('Tracker', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.stubGlobal('fetch', successfulFetch());
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 Chrome/120.0 Windows NT 10.0',
      sendBeacon: undefined,
    });
    window.history.replaceState({}, '', '/?token=hidden&env=test');
    localStorage.clear();
    sessionStorage.clear();
  });

  it('校验配置并返回 Result，不抛出异常', () => {
    const tracker = new Tracker();
    const invalid = tracker.init(config({ sampleRate: 2 }));
    expect(invalid.ok).toBe(false);
    expect(createTracker()).toBeInstanceOf(Tracker);
    const invalidCallback = new Tracker().init({
      ...config(),
      beforeReport: 'not-a-function' as unknown as TrackerConfig['beforeReport'],
    } as unknown as TrackerConfig);
    expect(invalidCallback.ok).toBe(false);
    expect(tracker.init(config()).ok).toBe(true);
    expect(tracker.init(config()).ok).toBe(false);
  });

  it('组装 snake_case 事件、合并 tags/extra 并发送批次', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      successfulFetch((value) => bodies.push(value)),
    );
    const tracker = new Tracker();
    expect(tracker.init(config()).ok).toBe(true);
    expect(tracker.setTags({ env: 'prod', shared: 'global' }).ok).toBe(true);
    expect(tracker.setExtra({ user: { id: 1 }, shared: 'global' }).ok).toBe(true);
    expect(
      tracker.report({
        event_type: 'custom',
        tags: { shared: 'event' },
        extra: { trace: true },
        payload: { answer: 42 },
      }).ok,
    ).toBe(true);
    const result = await tracker.flush();
    expect(result.success).toBe(true);
    expect(result.sent).toBe(1);
    const request = JSON.parse(bodies[0] ?? '{}') as {
      app_id?: string;
      events?: Array<Record<string, unknown>>;
    };
    expect(request.app_id).toBe('test-app');
    expect(request.events?.[0]).toMatchObject({
      app_id: 'test-app',
      event_type: 'custom',
      page_url: expect.stringContaining('token=%5BREDACTED%5D'),
      tags: { env: 'prod', shared: 'event' },
      extra: { trace: true, shared: 'global' },
      payload: { answer: 42 },
    });
  });

  it('beforeReport 异常会被封装，null 会丢弃事件', async () => {
    const callback = vi.fn(() => {
      throw new Error('user callback failed');
    });
    const tracker = new Tracker();
    expect(tracker.init(config({ beforeReport: callback })).ok).toBe(true);
    const failed = tracker.report({ event_type: 'error' });
    expect(failed.ok).toBe(false);
    expect(callback).toHaveBeenCalledOnce();

    const dropper = new Tracker();
    expect(dropper.init(config({ beforeReport: () => null })).ok).toBe(true);
    expect(dropper.report({ event_type: 'dropped' }).ok).toBe(true);
    expect((await dropper.flush()).sent).toBe(0);

    const malformed = new Tracker();
    const malformedCallback = (() => 'not-an-event') as unknown as NonNullable<
      TrackerConfig['beforeReport']
    >;
    expect(malformed.init(config({ beforeReport: malformedCallback })).ok).toBe(true);
    expect(malformed.report({ event_type: 'malformed' }).ok).toBe(false);

    const reserved = new Tracker();
    expect(
      reserved.init(
        config({
          beforeReport: (event) => ({ ...event, app_id: 'other-app' }),
        }),
      ).ok,
    ).toBe(true);
    const reservedResult = reserved.report({ event_type: 'reserved' });
    expect(reservedResult.ok).toBe(false);
    if (!reservedResult.ok) expect(reservedResult.error.code).toBe('PLUGIN_ERROR');
    reserved.destroy();
  });

  it('同一 flush Promise 可复用，close 幂等并阻止新事件', async () => {
    let resolveFetch: (() => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = () => resolve(new Response(null, { status: 204 }));
          }),
      ),
    );
    const tracker = new Tracker();
    tracker.init(config());
    tracker.report({ event_type: 'one' });
    const first = tracker.flush(1000);
    const second = tracker.flush(1000);
    expect(first).toBe(second);
    resolveFetch?.();
    await first;
    await tracker.close(100);
    await tracker.close(100);
    expect(tracker.report({ event_type: 'after_close' }).ok).toBe(false);
  });

  it('AbortSignal 取消时 flush resolve false 而不是 reject', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_input: RequestInfo | URL, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('aborted', 'AbortError')),
            );
          }),
      ),
    );
    const tracker = new Tracker();
    tracker.init(config());
    tracker.report({ event_type: 'cancel' });
    const controller = new AbortController();
    const promise = tracker.flush(1000, controller.signal);
    controller.abort();
    const result = await promise;
    expect(result.success).toBe(false);
    expect(result.error?.code).toBe('ABORTED');
  });

  it('插件可在 init 前后注册并执行 cleanup', () => {
    let applied = 0;
    let cleaned = 0;
    const plugin: TrackerPlugin = {
      name: 'test-plugin',
      apply: (_context) => {
        applied += 1;
        return () => {
          cleaned += 1;
        };
      },
    };
    const tracker = new Tracker();
    tracker.use(plugin);
    tracker.init(config());
    expect(applied).toBe(1);
    tracker.destroy();
    expect(cleaned).toBe(1);
  });

  it('sampleRate 为 0 时保持会话级采样关闭', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const tracker = new Tracker();
    tracker.init(config({ sampleRate: 0 }));
    expect(tracker.report({ event_type: 'sampled_out' }).ok).toBe(true);
  });

  it('覆盖初始化、插件和关闭边界错误', async () => {
    const tracker = new Tracker();
    expect(tracker.report({ event_type: 'before_init' }).ok).toBe(false);
    expect((await tracker.flush()).success).toBe(false);
    expect(tracker.init(config({ appId: '' })).ok).toBe(false);
    expect(tracker.init(config({ reportUrl: '' })).ok).toBe(false);
    const invalidPlugin = { name: '', apply: () => undefined } as unknown as TrackerPlugin;
    expect(tracker.use(invalidPlugin).ok).toBe(false);

    const plugin: TrackerPlugin = { name: 'late', apply: () => undefined };
    expect(tracker.use(plugin).ok).toBe(true);
    expect(tracker.use(plugin).ok).toBe(false);
    expect(tracker.init(config()).ok).toBe(true);
    const latePlugin: TrackerPlugin = { name: 'late-2', apply: () => undefined };
    expect(tracker.use(latePlugin).ok).toBe(true);
    tracker.destroy();
    expect(tracker.setTags({ after: true }).ok).toBe(false);
    expect(tracker.setExtra({ after: true }).ok).toBe(false);
    expect(tracker.use({ name: 'closed', apply: () => undefined }).ok).toBe(false);
    expect((await tracker.flush()).error?.code).toBe('SDK_CLOSED');

    const broken = new Tracker();
    broken.use({
      name: 'broken',
      apply: () => {
        throw new Error('plugin');
      },
    });
    expect(broken.init(config()).ok).toBe(false);

    const closeBeforeInit = new Tracker();
    await closeBeforeInit.close(1);
    expect(closeBeforeInit.init(config()).ok).toBe(false);
  });

  it('队列调度宿主异常时 report 仍返回类型化 Result', () => {
    vi.stubGlobal('requestIdleCallback', () => {
      throw new Error('idle unavailable');
    });
    const tracker = new Tracker();
    expect(tracker.init(config()).ok).toBe(true);
    const result = tracker.report({ event_type: 'idle-error' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('PERSISTENCE_ERROR');
    vi.unstubAllGlobals();
    tracker.destroy();
  });

  it('覆盖公开边界校验与已初始化插件失败回滚', () => {
    const closed = new Tracker();
    expect(closed.close(1)).toBeInstanceOf(Promise);
    expect(closed.use({ name: 'closed', apply: () => undefined }).ok).toBe(false);
    expect(closed.init(config({ appId: 'closed-app' })).ok).toBe(false);

    const tracker = new Tracker();
    expect(
      tracker.use({
        get name(): string {
          throw new Error('name');
        },
        apply: () => undefined,
      }).ok,
    ).toBe(false);
    expect(tracker.init(config({ appId: 'boundary-app', beforeReport: () => undefined })).ok).toBe(
      true,
    );
    expect(tracker.setTags(null as unknown as Record<string, unknown>).ok).toBe(false);
    expect(tracker.setExtra([] as unknown as Record<string, unknown>).ok).toBe(false);
    const throwingRecord = {
      get value(): string {
        throw new Error('value');
      },
    } as unknown as Record<string, unknown>;
    expect(tracker.setTags(throwingRecord).ok).toBe(false);
    expect(tracker.setExtra(throwingRecord).ok).toBe(false);
    expect(tracker.report({ event_type: '' }).ok).toBe(false);
    expect(
      tracker.report({ event_type: 'bad-tags', tags: [] as unknown as Record<string, unknown> }).ok,
    ).toBe(false);
    expect(
      tracker.report({ event_type: 'bad-extra', extra: [] as unknown as Record<string, unknown> })
        .ok,
    ).toBe(false);
    expect(
      tracker.report({
        event_type: 'bad-payload',
        payload: [] as unknown as Record<string, unknown>,
      }).ok,
    ).toBe(false);
    const throwingInput = {
      get event_type(): string {
        throw new Error('event type');
      },
    } as unknown as Parameters<Tracker['report']>[0];
    expect(tracker.report(throwingInput).ok).toBe(false);
    const throwingFields = {
      event_type: 'throwing-fields',
      get payload(): Record<string, unknown> {
        throw new Error('payload');
      },
    } as unknown as Parameters<Tracker['report']>[0];
    expect(tracker.report(throwingFields).ok).toBe(false);
    expect(tracker.report({ event_type: 'undefined-callback' }).ok).toBe(true);

    const listener = vi.fn();
    const broken: TrackerPlugin = {
      name: 'broken-after-listener',
      apply: () => {
        throw new Error('broken');
      },
    };
    // 使用结构化插件手动模拟 apply 中途注册监听器再抛错。
    const partial = {
      name: 'partial',
      apply: (context: PluginContext) => {
        context.addListener(window, 'partial-test', listener);
        throw new Error('partial');
      },
    } satisfies TrackerPlugin;
    expect(tracker.use(broken).ok).toBe(false);
    expect(tracker.use(partial).ok).toBe(false);
    const unnamedBroken = {
      get name(): string {
        throw new Error('plugin name');
      },
      apply: () => {
        throw new Error('plugin apply');
      },
    } as unknown as TrackerPlugin;
    const unnamedTracker = new Tracker();
    expect(unnamedTracker.use(unnamedBroken).ok).toBe(false);
    // 让 pluginNameSafe 的异常分支也保持 Result 封装。
    let nameReads = 0;
    const lateBroken = {
      get name(): string {
        nameReads += 1;
        return nameReads === 1
          ? 'late-broken'
          : (() => {
              throw new Error('late name');
            })();
      },
      apply: () => {
        throw new Error('late apply');
      },
    } as unknown as TrackerPlugin;
    const lateTracker = new Tracker();
    expect(lateTracker.use(lateBroken).ok).toBe(true);
    expect(lateTracker.init(config({ appId: 'late-broken-app' })).ok).toBe(false);
    const invalidConfigTracker = new Tracker();
    expect(
      invalidConfigTracker.init({ ...config(), persistQueue: 'yes' as unknown as boolean }).ok,
    ).toBe(false);

    const cleanupThrowingTracker = new Tracker();
    cleanupThrowingTracker.use({
      name: 'cleanup-throws',
      apply: () => () => {
        throw new Error('cleanup');
      },
    });
    cleanupThrowingTracker.init(config({ appId: 'cleanup-throws-app' }));
    expect(() => cleanupThrowingTracker.destroy()).not.toThrow();

    const rollbackTracker = new Tracker();
    rollbackTracker.init(config({ appId: 'rollback-throws-app' }));
    const throwingTarget = {
      addEventListener: () => undefined,
      removeEventListener: () => {
        throw new Error('remove');
      },
    } as unknown as EventTarget;
    expect(
      rollbackTracker.use({
        name: 'rollback-throws',
        apply: (context) => {
          context.addListener(throwingTarget, 'rollback', () => undefined);
          throw new Error('apply');
        },
      }).ok,
    ).toBe(false);

    const visibilitySpy = vi.spyOn(document, 'addEventListener').mockImplementationOnce(() => {
      throw new Error('visibility');
    });
    const visibilityTracker = new Tracker();
    expect(visibilityTracker.init(config({ appId: 'visibility-throws-app' })).ok).toBe(true);
    visibilitySpy.mockRestore();
    visibilityTracker.destroy();
    window.dispatchEvent(new Event('partial-test'));
    expect(listener).not.toHaveBeenCalled();
    tracker.destroy();
    unnamedTracker.destroy();
    lateTracker.destroy();
    invalidConfigTracker.destroy();
    rollbackTracker.destroy();
  });

  it('hidden visibility 会触发立即刷新', async () => {
    const tracker = new Tracker();
    tracker.init(config());
    tracker.report({ event_type: 'visibility' });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
  });
});
