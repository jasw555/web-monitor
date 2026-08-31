import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTracker, Tracker } from '../../core/src/index';
import type { JsonObject, PluginContext, TrackerConfig, TrackerPlugin } from '../../core/src/types';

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

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

describe('Tracker', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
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

  it('配置 accessor 重入 init/close 时保持单一生命周期且不泄漏队列', async () => {
    const reentrant = new Tracker();
    let nestedInit: ReturnType<Tracker['init']> | undefined;
    const outerConfig = {
      get appId(): string {
        nestedInit = reentrant.init(config({ appId: 'inner-app' }));
        return 'outer-app';
      },
      reportUrl: 'https://collector.test/events',
      sampleRate: 1,
    } satisfies TrackerConfig;
    expect(reentrant.init(outerConfig).ok).toBe(true);
    expect(nestedInit?.ok).toBe(false);
    if (nestedInit && !nestedInit.ok) expect(nestedInit.error.code).toBe('ALREADY_INITIALIZED');
    await reentrant.close();

    const closing = new Tracker();
    let closePromise: Promise<void> | undefined;
    const closingConfig = {
      get appId(): string {
        closePromise = closing.close();
        return 'closing-config-app';
      },
      reportUrl: 'https://collector.test/events',
      sampleRate: 1,
      persistQueue: true,
    } satisfies TrackerConfig;
    const result = closing.init(closingConfig);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('SDK_CLOSED');
    await closePromise;
    expect(closing.init(config({ appId: 'must-stay-closed' })).ok).toBe(false);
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

  it('事件 getter 或 beforeReport 重入 close 后不得在最终 flush 之后继续入队', async () => {
    const beforeReportTracker = new Tracker();
    let beforeReportClose: Promise<void> | undefined;
    expect(
      beforeReportTracker.init(
        config({
          appId: 'close-in-before-report',
          beforeReport: (event) => {
            beforeReportClose = beforeReportTracker.close();
            return event;
          },
        }),
      ).ok,
    ).toBe(true);
    const beforeReportResult = beforeReportTracker.report({ event_type: 'must_not_queue' });
    expect(beforeReportResult.ok).toBe(false);
    if (!beforeReportResult.ok) expect(beforeReportResult.error.code).toBe('SDK_CLOSED');
    await beforeReportClose;

    const getterTracker = new Tracker();
    expect(getterTracker.init(config({ appId: 'close-in-event-getter' })).ok).toBe(true);
    let getterClose: Promise<void> | undefined;
    const input = {
      get event_type(): string {
        getterClose = getterTracker.close();
        return 'must_not_queue';
      },
    };
    const getterResult = getterTracker.report(input);
    expect(getterResult.ok).toBe(false);
    if (!getterResult.ok) expect(getterResult.error.code).toBe('SDK_CLOSED');
    await getterClose;
  });

  it('beforeReport 修改嵌套数据后丢弃或抛错，不会污染后续事件', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      successfulFetch((value) => bodies.push(value)),
    );
    const receivedValues: string[] = [];
    let calls = 0;
    const tracker = new Tracker();
    expect(
      tracker.init(
        config({
          appId: 'isolated-callback',
          beforeReport: (event) => {
            calls += 1;
            const nested = event.tags.nested;
            if (isJsonObject(nested)) {
              receivedValues.push(typeof nested.value === 'string' ? nested.value : 'missing');
              if (calls < 3) nested.value = 'mutated-by-user';
            }
            if (calls === 1) return null;
            if (calls === 2) throw new Error('callback failed after mutation');
            return event;
          },
        }),
      ).ok,
    ).toBe(true);
    expect(tracker.setTags({ nested: { value: 'original' } }).ok).toBe(true);

    expect(tracker.report({ event_type: 'drop-after-mutation' }).ok).toBe(true);
    expect(tracker.report({ event_type: 'throw-after-mutation' }).ok).toBe(false);
    expect(tracker.report({ event_type: 'send-original' }).ok).toBe(true);
    await expect(tracker.flush()).resolves.toMatchObject({ success: true, sent: 1 });

    expect(receivedValues).toEqual(['original', 'original', 'original']);
    const request = JSON.parse(bodies[0] ?? '{}') as {
      events?: Array<{ tags?: { nested?: { value?: string } } }>;
    };
    expect(request.events?.[0]?.tags?.nested?.value).toBe('original');
    await tracker.close();
  });

  it('拒绝非 JSON 数据，并在 report 时深快照调用方数据', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      successfulFetch((value) => bodies.push(value)),
    );
    const tracker = new Tracker();
    expect(tracker.init(config({ appId: 'json-boundary' })).ok).toBe(true);

    const nested: JsonObject = { state: 'before' };
    expect(tracker.report({ event_type: 'snapshot', payload: { nested } }).ok).toBe(true);
    nested.state = 'after';
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const invalidCircular = tracker.report({
      event_type: 'circular',
      payload: circular as unknown as JsonObject,
    });
    const invalidBigInt = tracker.report({
      event_type: 'bigint',
      payload: { value: 1n } as unknown as JsonObject,
    });
    expect(invalidCircular.ok).toBe(false);
    expect(invalidBigInt.ok).toBe(false);
    if (!invalidCircular.ok) expect(invalidCircular.error.code).toBe('INVALID_EVENT');
    if (!invalidBigInt.ok) expect(invalidBigInt.error.code).toBe('INVALID_EVENT');

    await expect(tracker.flush()).resolves.toMatchObject({ success: true, sent: 1 });
    const request = JSON.parse(bodies[0] ?? '{}') as {
      events?: Array<{ payload?: { nested?: { state?: string } } }>;
    };
    expect(request.events?.[0]?.payload?.nested?.state).toBe('before');
    tracker.destroy();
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

  it('close 先执行插件最终采集，再刷新并释放实例', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      successfulFetch((value) => bodies.push(value)),
    );
    const tracker = new Tracker();
    tracker.use({
      name: 'close-finalizer',
      apply: (context) => () => {
        context.report({ event_type: 'close_final' });
      },
    });
    expect(tracker.init(config({ appId: 'close-finalizer-app' })).ok).toBe(true);

    await tracker.close();

    const requests = bodies.map(
      (body) => JSON.parse(body) as { events?: Array<{ event_type?: string }> },
    );
    expect(
      requests.some((request) =>
        request.events?.some((event) => event.event_type === 'close_final'),
      ),
    ).toBe(true);
    expect((await tracker.flush()).error?.code).toBe('SDK_CLOSED');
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

  it('close 会取消调用方可控的旧 flush，并执行独立的最终刷新', async () => {
    const bodies: string[] = [];
    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        calls += 1;
        if (typeof init?.body === 'string') bodies.push(init.body);
        if (calls === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new DOMException('aborted', 'AbortError'));
            });
          });
        }
        return Promise.resolve(new Response(null, { status: 204 }));
      }),
    );
    const tracker = new Tracker();
    expect(tracker.init(config({ appId: 'close-independent-flush' })).ok).toBe(true);
    expect(tracker.report({ event_type: 'must_survive_abort' }).ok).toBe(true);
    const controller = new AbortController();
    const callerFlush = tracker.flush(10_000, controller.signal);

    const closing = tracker.close(1000);
    controller.abort();

    await expect(callerFlush).resolves.toMatchObject({ success: false });
    await closing;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(
      bodies.every((body) =>
        (JSON.parse(body) as { events?: Array<{ event_type?: string }> }).events?.some(
          (event) => event.event_type === 'must_survive_abort',
        ),
      ),
    ).toBe(true);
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

  it('插件 apply 内注册新插件时只应用一次，父事务失败不会留下幽灵插件', async () => {
    const tracker = new Tracker();
    let nestedResult: ReturnType<Tracker['use']> | undefined;
    let childApplies = 0;
    const child: TrackerPlugin = {
      name: 'nested-child',
      apply: () => {
        childApplies += 1;
      },
    };
    tracker.use({
      name: 'nested-parent',
      apply: () => {
        nestedResult = tracker.use(child);
      },
    });

    expect(tracker.init(config({ appId: 'nested-plugin-app' })).ok).toBe(true);
    expect(nestedResult?.ok).toBe(true);
    expect(childApplies).toBe(1);
    await tracker.close();

    const failing = new Tracker();
    failing.use({
      name: 'failing-parent',
      apply: () => {
        expect(failing.use(child).ok).toBe(true);
        throw new Error('parent failed');
      },
    });
    expect(failing.init(config({ appId: 'nested-failure-app' })).ok).toBe(false);
    expect(failing.init(config({ appId: 'nested-failure-app' })).ok).toBe(true);
    expect(childApplies).toBe(1);
    await failing.close();

    const late = new Tracker();
    expect(late.init(config({ appId: 'late-nested-failure-app' })).ok).toBe(true);
    const lateResult = late.use({
      name: 'late-failing-parent',
      apply: () => {
        expect(late.use(child).ok).toBe(true);
        throw new Error('late parent failed');
      },
    });
    expect(lateResult.ok).toBe(false);
    expect(late.use(child).ok).toBe(true);
    expect(childApplies).toBe(2);
    await late.close();
  });

  it('插件初始化或 late use 内重入 close 时回滚局部资源且不再安装全局监听', async () => {
    const visibilitySpy = vi.spyOn(document, 'addEventListener');
    const listener = vi.fn();
    const returnedCleanup = vi.fn();
    const tracker = new Tracker();
    let closing: Promise<void> | undefined;
    tracker.use({
      name: 'close-during-init',
      apply: (context) => {
        context.addListener(window, 'closed-plugin-event', listener);
        closing = tracker.close();
        return returnedCleanup;
      },
    });

    const initResult = tracker.init(config({ appId: 'close-during-init-app' }));
    expect(initResult.ok).toBe(false);
    if (!initResult.ok) expect(initResult.error.code).toBe('SDK_CLOSED');
    await closing;
    window.dispatchEvent(new Event('closed-plugin-event'));
    expect(listener).not.toHaveBeenCalled();
    expect(returnedCleanup).toHaveBeenCalledOnce();
    expect(visibilitySpy.mock.calls.filter(([type]) => type === 'visibilitychange')).toHaveLength(
      0,
    );
    visibilitySpy.mockRestore();

    const lateTracker = new Tracker();
    expect(lateTracker.init(config({ appId: 'close-during-use-app' })).ok).toBe(true);
    let lateClosing: Promise<void> | undefined;
    const lateCleanup = vi.fn();
    const lateResult = lateTracker.use({
      name: 'close-during-use',
      apply: (context) => {
        context.addListener(window, 'closed-late-event', listener);
        lateClosing = lateTracker.close();
        return lateCleanup;
      },
    });
    expect(lateResult.ok).toBe(false);
    await lateClosing;
    window.dispatchEvent(new Event('closed-late-event'));
    expect(listener).not.toHaveBeenCalled();
    expect(lateCleanup).toHaveBeenCalledOnce();
  });

  it('成功或失败插件保留 context 时，异步资源仍受插件作用域约束', async () => {
    const listener = vi.fn();
    let activeContext: PluginContext | undefined;
    const tracker = new Tracker();
    tracker.use({
      name: 'retained-context',
      apply: (context) => {
        activeContext = context;
      },
    });
    expect(tracker.init(config({ appId: 'retained-context-app' })).ok).toBe(true);
    activeContext?.addListener(window, 'retained-event', listener);
    window.dispatchEvent(new Event('retained-event'));
    expect(listener).toHaveBeenCalledOnce();
    await tracker.close();
    window.dispatchEvent(new Event('retained-event'));
    expect(listener).toHaveBeenCalledOnce();
    const closedCleanup = activeContext?.addListener(window, 'retained-event', listener);
    closedCleanup?.();
    expect(activeContext?.report({ event_type: 'after_scope_close' }).ok).toBe(false);

    let failedContext: PluginContext | undefined;
    const failed = new Tracker();
    failed.init(config({ appId: 'failed-retained-context-app' }));
    expect(
      failed.use({
        name: 'failed-retained-context',
        apply: (context) => {
          failedContext = context;
          throw new Error('failed scope');
        },
      }).ok,
    ).toBe(false);
    failedContext?.addListener(window, 'failed-retained-event', listener);
    window.dispatchEvent(new Event('failed-retained-event'));
    expect(listener).toHaveBeenCalledOnce();
    expect(failedContext?.report({ event_type: 'after_scope_failure' }).ok).toBe(false);
    await failed.close();
  });

  it('插件安装失败会回滚其同步上报，初始化重试不会产生重复事件', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      successfulFetch((value) => bodies.push(value)),
    );
    const tracker = new Tracker();
    tracker.use({
      name: 'initial-event',
      apply: (context) => {
        context.report({ event_type: 'initial_once' });
      },
    });
    tracker.use({
      name: 'failing-init',
      apply: (context) => {
        context.report({ event_type: 'must_rollback' });
        throw new Error('init failed');
      },
    });

    expect(tracker.init(config({ appId: 'plugin-rollback', persistQueue: true })).ok).toBe(false);
    expect(tracker.init(config({ appId: 'plugin-rollback', persistQueue: true })).ok).toBe(true);
    await expect(tracker.flush()).resolves.toMatchObject({ success: true, sent: 1 });

    const lateFailure = tracker.use({
      name: 'failing-late-use',
      apply: (context) => {
        context.report({ event_type: 'late_must_rollback' });
        throw new Error('late apply failed');
      },
    });
    expect(lateFailure.ok).toBe(false);
    await expect(tracker.flush()).resolves.toMatchObject({ success: true, sent: 0 });

    const sentTypes = bodies.flatMap((body) => {
      const request = JSON.parse(body) as { events?: Array<{ event_type?: string }> };
      return request.events?.map((event) => event.event_type) ?? [];
    });
    expect(sentTypes).toEqual(['initial_once']);
    await tracker.close();
  });

  it('插件事务中的 flush/close 不会发送尚未提交的事件', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      successfulFetch((value) => bodies.push(value)),
    );
    const late = new Tracker();
    expect(late.init(config({ appId: 'transaction-flush-app' })).ok).toBe(true);
    let flushDuringApply: Promise<Awaited<ReturnType<Tracker['flush']>>> | undefined;
    const failedUse = late.use({
      name: 'flush-before-throw',
      apply: (context) => {
        expect(context.report({ event_type: 'uncommitted_flush' }).ok).toBe(true);
        flushDuringApply = late.flush();
        throw new Error('rollback');
      },
    });
    expect(failedUse.ok).toBe(false);
    await expect(flushDuringApply).resolves.toMatchObject({
      success: false,
      error: { code: 'PLUGIN_ERROR' },
    });
    await expect(late.flush()).resolves.toEqual({ success: true, sent: 0 });
    expect(bodies).toEqual([]);
    await late.close();

    const duringInit = new Tracker();
    let closing: Promise<void> | undefined;
    duringInit.use({
      name: 'close-before-commit',
      apply: (context) => {
        expect(context.report({ event_type: 'uncommitted_close' }).ok).toBe(true);
        closing = duringInit.close();
      },
    });
    const initResult = duringInit.init(config({ appId: 'transaction-close-app' }));
    expect(initResult.ok).toBe(false);
    if (!initResult.ok) expect(initResult.error.code).toBe('SDK_CLOSED');
    await closing;
    expect(bodies).toEqual([]);
  });

  it('失败插件经 clear(true) 搬入保留缓存的事件仍会完整回滚', async () => {
    const bodies: string[] = [];
    vi.stubGlobal(
      'fetch',
      successfulFetch((value) => bodies.push(value)),
    );
    const appId = 'transaction-preserved-queue-app';
    const tracker = new Tracker();
    expect(tracker.init(config({ appId, persistQueue: true })).ok).toBe(true);
    expect(tracker.report({ event_type: 'must_survive_rollback' }).ok).toBe(true);
    const failedUse = tracker.use({
      name: 'clear-preserved-before-throw',
      apply: (context) => {
        expect(context.report({ event_type: 'must_not_persist' }).ok).toBe(true);
        tracker.clear(true);
        throw new Error('rollback preserved queue');
      },
    });
    expect(failedUse.ok).toBe(false);
    await tracker.close();

    const recovered = new Tracker();
    expect(recovered.init(config({ appId, persistQueue: true })).ok).toBe(true);
    await expect(recovered.flush()).resolves.toEqual({ success: true, sent: 1 });
    await recovered.close();
    const sentTypes = bodies.flatMap(
      (body) =>
        (JSON.parse(body) as { events?: Array<{ event_type?: string }> }).events?.map(
          (event) => event.event_type,
        ) ?? [],
    );
    expect(sentTypes).not.toContain('must_not_persist');
    expect(sentTypes).toEqual(['must_survive_rollback']);
  });

  it('失败插件不会取消事务前已经在发送的事件', async () => {
    const bodies: string[] = [];
    let resolveFetch: (() => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        if (typeof init?.body === 'string') bodies.push(init.body);
        return new Promise<Response>((resolve) => {
          resolveFetch = () => resolve(new Response(null, { status: 204 }));
        });
      }),
    );
    const tracker = new Tracker();
    expect(tracker.init(config({ appId: 'inflight-transaction-app' })).ok).toBe(true);
    expect(tracker.report({ event_type: 'existing_event' }).ok).toBe(true);
    const existingFlush = tracker.flush(1000);

    const failedUse = tracker.use({
      name: 'failed-during-existing-flush',
      apply: (context) => {
        context.report({ event_type: 'must_rollback' });
        throw new Error('rollback');
      },
    });
    expect(failedUse.ok).toBe(false);
    resolveFetch?.();

    await expect(existingFlush).resolves.toEqual({ success: true, sent: 1 });
    await expect(tracker.flush()).resolves.toEqual({ success: true, sent: 0 });
    expect(fetch).toHaveBeenCalledOnce();
    const sentTypes = bodies.flatMap(
      (body) =>
        (JSON.parse(body) as { events?: Array<{ event_type?: string }> }).events?.map(
          (event) => event.event_type,
        ) ?? [],
    );
    expect(sentTypes).toEqual(['existing_event']);
    await tracker.close();
  });

  it('addListener 只读取一次 options，并清理注册后抛错的目标', async () => {
    const target = new CaptureAwareTarget();
    const listener = vi.fn();
    let captureReads = 0;
    const options: AddEventListenerOptions = {
      get capture(): boolean {
        captureReads += 1;
        return captureReads > 1;
      },
    };
    const tracker = new Tracker();
    tracker.use({
      name: 'mutable-listener-options',
      apply: (context) => {
        context.addListener(target, 'tracked', listener, options);
      },
    });
    expect(tracker.init(config({ appId: 'listener-options-app' })).ok).toBe(true);
    target.dispatchEvent(new Event('tracked'));
    expect(listener).toHaveBeenCalledOnce();

    await tracker.close();
    target.dispatchEvent(new Event('tracked'));
    expect(listener).toHaveBeenCalledOnce();
    expect(target.listenerCount).toBe(0);
    expect(captureReads).toBe(1);

    const throwingTarget = new ThrowingAfterRegistrationTarget();
    const failed = new Tracker();
    expect(failed.init(config({ appId: 'throwing-listener-target-app' })).ok).toBe(true);
    expect(
      failed.use({
        name: 'throwing-listener-target',
        apply: (context) => {
          context.addListener(throwingTarget, 'tracked', listener);
        },
      }).ok,
    ).toBe(false);
    expect(throwingTarget.listenerCount).toBe(0);
    await failed.close();

    const reentrant = new Tracker();
    expect(reentrant.init(config({ appId: 'reentrant-listener-target-app' })).ok).toBe(true);
    let reentrantClosing: Promise<void> | undefined;
    const reentrantTarget = new ReentrantRegistrationTarget(() => {
      reentrantClosing = reentrant.close();
    });
    const reentrantResult = reentrant.use({
      name: 'reentrant-listener-target',
      apply: (context) => {
        context.addListener(reentrantTarget, 'tracked', listener);
      },
    });
    expect(reentrantResult.ok).toBe(false);
    await reentrantClosing;
    expect(reentrantTarget.listenerCount).toBe(0);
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

  it('idle 调度 API 异常时降级为定时器，不拒绝已入队事件', async () => {
    vi.stubGlobal('requestIdleCallback', () => {
      throw new Error('idle unavailable');
    });
    const tracker = new Tracker();
    expect(tracker.init(config()).ok).toBe(true);
    const result = tracker.report({ event_type: 'idle-error' });
    expect(result.ok).toBe(true);
    await tracker.close();
    vi.unstubAllGlobals();
  });

  it('覆盖公开边界校验与已初始化插件失败回滚', async () => {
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
    expect(tracker.setTags(null as unknown as JsonObject).ok).toBe(false);
    expect(tracker.setExtra([] as unknown as JsonObject).ok).toBe(false);
    const throwingRecord = {
      get value(): string {
        throw new Error('value');
      },
    } as unknown as JsonObject;
    expect(tracker.setTags(throwingRecord).ok).toBe(false);
    expect(tracker.setExtra(throwingRecord).ok).toBe(false);
    const throwingPrototype = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw new Error('prototype');
        },
      },
    ) as JsonObject;
    expect(tracker.setTags(throwingPrototype).ok).toBe(false);
    expect(tracker.report({ event_type: '' }).ok).toBe(false);
    expect(tracker.report({ event_type: 'bad-tags', tags: [] as unknown as JsonObject }).ok).toBe(
      false,
    );
    expect(tracker.report({ event_type: 'bad-extra', extra: [] as unknown as JsonObject }).ok).toBe(
      false,
    );
    expect(
      tracker.report({
        event_type: 'bad-payload',
        payload: [] as unknown as JsonObject,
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
      get payload(): JsonObject {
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
    await tracker.close();
    unnamedTracker.destroy();
    lateTracker.destroy();
    invalidConfigTracker.destroy();
    rollbackTracker.destroy();
  });

  it('hidden visibility 会触发立即刷新', async () => {
    const beaconBodies: Blob[] = [];
    const beacon = vi.fn((_url: string, data?: BodyInit | null) => {
      if (data instanceof Blob) beaconBodies.push(data);
      return true;
    });
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 Chrome/120.0 Windows NT 10.0',
      sendBeacon: beacon,
    });
    const tracker = new Tracker();
    tracker.init(config({ appId: 'visibility-app' }));
    tracker.report({ event_type: 'visibility' });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(beacon).toHaveBeenCalled());
    const bodies = await Promise.all(beaconBodies.map(async (body) => body.text()));
    expect(
      bodies.some((body) => {
        const payload = JSON.parse(body) as { app_id?: string };
        return payload.app_id === 'visibility-app';
      }),
    ).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
    await tracker.close();
  });

  it('init 后注册的插件也能在 hidden flush 前提交最终事件', async () => {
    const beaconBodies: Blob[] = [];
    const beacon = vi.fn((_url: string, data?: BodyInit | null) => {
      if (data instanceof Blob) beaconBodies.push(data);
      return true;
    });
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 Chrome/120.0 Windows NT 10.0',
      sendBeacon: beacon,
    });
    const tracker = new Tracker();
    expect(tracker.init(config({ appId: 'late-hidden-app' })).ok).toBe(true);
    expect(
      tracker.use({
        name: 'late-hidden-finalizer',
        apply: (context) => {
          context.addListener(document, 'visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
              context.report({ event_type: 'late_hidden_final' });
            }
          });
        },
      }).ok,
    ).toBe(true);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(beacon).toHaveBeenCalled());

    const requests = await Promise.all(
      beaconBodies.map(
        async (body) =>
          JSON.parse(await body.text()) as { events?: Array<{ event_type?: string }> },
      ),
    );
    expect(
      requests.some((request) =>
        request.events?.some((event) => event.event_type === 'late_hidden_final'),
      ),
    ).toBe(true);
    await tracker.close();
  });
});

class CaptureAwareTarget implements EventTarget {
  private readonly listeners: Array<{
    readonly type: string;
    readonly listener: EventListenerOrEventListenerObject;
    readonly capture: boolean;
  }> = [];

  public get listenerCount(): number {
    return this.listeners.length;
  }

  public addEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void {
    if (!callback) return;
    this.listeners.push({ type, listener: callback, capture: readCapture(options) });
  }

  public removeEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: EventListenerOptions | boolean,
  ): void {
    if (!callback) return;
    const capture = readCapture(options);
    const index = this.listeners.findIndex(
      (item) => item.type === type && item.listener === callback && item.capture === capture,
    );
    if (index >= 0) this.listeners.splice(index, 1);
  }

  public dispatchEvent(event: Event): boolean {
    for (const item of [...this.listeners]) {
      if (item.type !== event.type) continue;
      if (typeof item.listener === 'function') item.listener.call(this, event);
      else item.listener.handleEvent(event);
    }
    return !event.defaultPrevented;
  }
}

class ThrowingAfterRegistrationTarget extends CaptureAwareTarget {
  public override addEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void {
    super.addEventListener(type, callback, options);
    throw new Error('listener target failed after registration');
  }
}

class ReentrantRegistrationTarget extends CaptureAwareTarget {
  public constructor(private readonly onAdd: () => void) {
    super();
  }

  public override addEventListener(
    type: string,
    callback: EventListenerOrEventListenerObject | null,
    options?: AddEventListenerOptions | boolean,
  ): void {
    this.onAdd();
    super.addEventListener(type, callback, options);
  }
}

function readCapture(options?: EventListenerOptions | boolean): boolean {
  return typeof options === 'boolean' ? options : options?.capture === true;
}
