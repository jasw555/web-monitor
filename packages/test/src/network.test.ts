import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NetworkPlugin } from '../../plugin-network/src';
import type { NetworkPluginOptions } from '../../plugin-network/src';
import type { JsonObject } from '../../plugin-network/src/types';
import { Tracker } from '../../core/src';
import { sendBatch } from '../../core/src/transport';
import { isInternalRequest, registerInternalRequest } from '../../utils/src/internalRequests';

const cleanups: Array<() => void> = [];
function install(options: NetworkPluginOptions = {}): JsonObject[] {
  const events: JsonObject[] = [];
  const cleanup = new NetworkPlugin(options).apply({
    report: (event): void => {
      if (event.payload) events.push(event.payload);
    },
  });
  cleanups.push(cleanup);
  return events;
}
class FakeXhr extends EventTarget {
  public status = 200;
  public readyState = 4;
  public open(_method: string, _url: string | URL): void {}
  public send(): void {}
}
/** 模拟 open 重置响应、DONE 先于 load，以及进行中重开不派发 abort 的原生顺序。 */
class StatefulXhr extends EventTarget {
  public status = 0;
  public readyState = 0;
  private sending = false;

  public open(_method: string, url: string | URL): void {
    if (url === '/invalid') throw new DOMException('invalid URL', 'SyntaxError');
    this.status = 0;
    this.readyState = 1;
    this.sending = false;
    this.dispatchEvent(new Event('readystatechange'));
  }

  public send(): void {
    if (this.readyState !== 1 || this.sending) {
      throw new DOMException('invalid state', 'InvalidStateError');
    }
    this.sending = true;
  }

  public respond(status: number): void {
    this.status = status;
    this.readyState = 4;
    this.sending = false;
    this.dispatchEvent(new Event('readystatechange'));
    this.dispatchEvent(new Event('load'));
  }
}
beforeEach((): void => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (): Promise<Response> => new Response('', { status: 200 })),
  );
  vi.stubGlobal('XMLHttpRequest', FakeXhr);
});
afterEach((): void => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('NetworkPlugin', (): void => {
  it('记录正常 fetch 并保持响应对象，清理敏感参数和 URL 凭据', async (): Promise<void> => {
    const events = install();
    const response = await fetch('https://user:pass@example.com/api?token=secret&normal=ok');
    expect(response.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      outcome: 'success',
      phase: 'complete',
      method: 'GET',
      timing_scope: 'response_headers',
    });
    expect(events[0]?.['url']).toBe('https://example.com/api?token=%5BREDACTED%5D&normal=ok');
  });
  it('同一请求只产生慢、无响应、结束三个阶段，不取消业务请求', async (): Promise<void> => {
    let resolveRequest: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (): Promise<Response> =>
          new Promise((resolve): void => {
            resolveRequest = resolve;
          }),
      ),
    );
    const events = install({ slowThresholdMs: 100, unresponsiveThresholdMs: 200 });
    const pending = fetch('/slow');
    await vi.advanceTimersByTimeAsync(100);
    expect(events[0]?.['phase']).toBe('slow');
    await vi.advanceTimersByTimeAsync(100);
    expect(events[1]?.['phase']).toBe('unresponsive');
    resolveRequest?.(new Response('ok'));
    await pending;
    expect(events.map((event): unknown => event['phase'])).toEqual([
      'slow',
      'unresponsive',
      'complete',
    ]);
    expect(new Set(events.map((event): unknown => event['request_id'])).size).toBe(1);
    expect(events[2]).toMatchObject({ outcome: 'success', duration_ms: 200 });
  });
  it.each([
    [404, 'http_error'],
    [500, 'http_error'],
    [408, 'timeout'],
    [504, 'timeout'],
  ])('分类 HTTP %s', async (status: string | number, outcome: string | number): Promise<void> => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (): Promise<Response> => new Response('', { status: Number(status) })),
    );
    const events = install();
    await fetch('/http');
    expect(events[0]?.['outcome']).toBe(outcome);
  });
  it.each([
    ['TimeoutError', 'timeout'],
    ['AbortError', 'aborted'],
    ['TypeError', 'network_error'],
  ])('分类拒绝 %s，原错误继续传给业务', async (name: string, outcome: string): Promise<void> => {
    const error = new DOMException('test', name);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (): Promise<Response> => {
        throw error;
      }),
    );
    const events = install();
    await expect(fetch('/error')).rejects.toBe(error);
    expect(events[0]?.['outcome']).toBe(outcome);
  });
  it('从 AbortSignal 的 reason 识别业务超时，自定义原因取消单独分类', async (): Promise<void> => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (): Promise<Response> => {
        throw new Error('aborted');
      }),
    );
    const events = install();
    const timeout = new AbortController();
    timeout.abort(new DOMException('time', 'TimeoutError'));
    await expect(
      fetch(new Request('https://example.com/api', { signal: timeout.signal })),
    ).rejects.toThrow();
    const cancel = new AbortController();
    cancel.abort('manual');
    await expect(fetch('/api', { signal: cancel.signal })).rejects.toThrow();
    expect(events.map((event): unknown => event['outcome'])).toEqual(['timeout', 'aborted']);
  });
  it('Request 输入和 init 方法覆盖生效，opaque 不判为网络失败', async (): Promise<void> => {
    const response = new Response();
    Object.defineProperty(response, 'status', { value: 0 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (): Promise<Response> => response),
    );
    const events = install();
    await fetch(new Request('https://example.com/a', { method: 'POST' }), { method: 'PUT' });
    expect(events[0]).toMatchObject({ method: 'PUT', outcome: 'opaque', status_code: 0 });
  });
  it.each(['AbortError', 'TimeoutError'])(
    '显式 signal:null 解除 Request 上的 %s 信号，不误判后续网络失败',
    async (name: string): Promise<void> => {
      const error = new TypeError('network failed');
      vi.stubGlobal(
        'fetch',
        vi.fn(async (): Promise<Response> => {
          throw error;
        }),
      );
      const controller = new AbortController();
      controller.abort(new DOMException('cancelled', name));
      const events = install();
      await expect(
        fetch(new Request('https://example.com/api', { signal: controller.signal }), {
          signal: null,
        }),
      ).rejects.toBe(error);
      expect(events[0]?.['outcome']).toBe('network_error');
    },
  );
  it('同步异常仍抛给调用者', (): void => {
    vi.stubGlobal(
      'fetch',
      vi.fn((): never => {
        throw new Error('sync');
      }),
    );
    const events = install();
    expect((): void => {
      void fetch('/sync');
    }).toThrow('sync');
    expect(events[0]?.['outcome']).toBe('network_error');
  });
  it('排除内部上报、指定 URL 以及非 HTTP 地址', async (): Promise<void> => {
    const events = install({ ignoreUrls: ['ignore', /skip/g] });
    await fetch('/ignore');
    await fetch('/skip');
    await fetch('/skip');
    await fetch('data:text/plain,ok');
    const init: RequestInit & { [key: symbol]: boolean } = {
      [Symbol.for('jasw.tracker.internal-request')]: true,
    };
    await fetch('/collector', init);
    expect(events).toHaveLength(0);
  });
  it('同一插件对象复用，任意关闭顺序保留其他实例，第三方包装不会被覆盖', async (): Promise<void> => {
    const plugin = new NetworkPlugin();
    const first = vi.fn();
    const second = vi.fn();
    const one = plugin.apply({ report: first });
    const two = plugin.apply({ report: second });
    cleanups.push(one, two);
    one();
    await fetch('/one');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
    const previous = fetch;
    const thirdParty: typeof fetch = (input, init): Promise<Response> => previous(input, init);
    globalThis.fetch = thirdParty;
    two();
    two();
    expect(globalThis.fetch).toBe(thirdParty);
    await fetch('/after');
    expect(second).toHaveBeenCalledOnce();
  });
  it('卸载会清理计时器，迟到响应不再上报', async (): Promise<void> => {
    let finish: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (): Promise<Response> =>
          new Promise((resolve): void => {
            finish = resolve;
          }),
      ),
    );
    const events = install();
    const promise = fetch('/pending');
    cleanups.pop()?.();
    await vi.advanceTimersByTimeAsync(20000);
    finish?.(new Response());
    await promise;
    expect(events).toHaveLength(0);
  });
  it.each([
    ['load', 'success'],
    ['timeout', 'timeout'],
    ['abort', 'aborted'],
    ['error', 'network_error'],
  ])('XHR %s 只记录一次完成', (type: string, outcome: string): void => {
    const events = install();
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/xhr');
    xhr.send();
    xhr.dispatchEvent(new Event(type));
    xhr.dispatchEvent(new Event('load'));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ outcome, transport: 'xhr', timing_scope: 'request_end' });
  });
  it('XHR 重用、未 open 的 send 和同步失败保持业务行为', (): void => {
    const events = install();
    const xhr = new XMLHttpRequest();
    xhr.send();
    expect(events).toHaveLength(0);
    xhr.open('GET', '/first');
    xhr.send();
    xhr.dispatchEvent(new Event('load'));
    xhr.open('POST', '/second');
    xhr.send();
    xhr.dispatchEvent(new Event('error'));
    expect(events).toHaveLength(2);
  });
  it.each(['load', 'readystatechange'])(
    '业务 %s 回调重开 XHR 时保留上一请求的状态，允许在 OPENED 回调发送下一请求',
    (type: string): void => {
      vi.stubGlobal('XMLHttpRequest', StatefulXhr);
      const events = install();
      const xhr = new StatefulXhr();
      let reopened = false;
      let sends = 0;
      xhr.addEventListener(type, (): void => {
        if (xhr.readyState === 4 && !reopened) {
          reopened = true;
          xhr.open('POST', '/second');
        }
      });
      xhr.addEventListener('readystatechange', (): void => {
        if (xhr.readyState === 1 && sends < (reopened ? 2 : 1)) {
          sends += 1;
          xhr.send();
        }
      });
      xhr.open('GET', '/first');
      xhr.respond(201);
      xhr.respond(202);
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        url: expect.stringContaining('/first'),
        status_code: 201,
        outcome: 'success',
      });
      expect(events[1]).toMatchObject({
        url: expect.stringContaining('/second'),
        method: 'POST',
        status_code: 202,
      });
    },
  );
  it('XHR 进行中重开会结束旧请求，失败的 open 和重复 send 保留原请求', async (): Promise<void> => {
    vi.stubGlobal('XMLHttpRequest', StatefulXhr);
    const events = install({ slowThresholdMs: 100, unresponsiveThresholdMs: 200 });
    const xhr = new StatefulXhr();
    xhr.open('GET', '/first');
    xhr.send();
    expect((): void => xhr.open('GET', '/invalid')).toThrow('invalid URL');
    expect((): void => xhr.send()).toThrow('invalid state');
    expect(events).toHaveLength(0);
    xhr.open('POST', '/second');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      outcome: 'aborted',
      phase: 'complete',
      url: expect.stringContaining('/first'),
    });
    xhr.send();
    xhr.respond(204);
    await vi.advanceTimersByTimeAsync(300);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      outcome: 'success',
      status_code: 204,
      url: expect.stringContaining('/second'),
    });
  });
  it('无 fetch / XHR 时安全降级，配置非法交给 core 隔离', (): void => {
    vi.stubGlobal('fetch', undefined);
    vi.stubGlobal('XMLHttpRequest', undefined);
    expect((): void => {
      install();
    }).not.toThrow();
    expect((): void => {
      install({ slowThresholdMs: 0 });
    }).toThrow();
    expect((): void => {
      install({ unresponsiveThresholdMs: 100 });
    }).toThrow();
  });
  it('上报失败不改变业务结果，无效 URL 不阻断请求', async (): Promise<void> => {
    cleanups.push(
      new NetworkPlugin().apply({
        report: (): never => {
          throw new Error('report');
        },
      }),
    );
    await expect(fetch('http://%')).resolves.toBeDefined();
    await expect(fetch('/ok')).resolves.toBeDefined();
  });
  it('与核心协议结构兼容，核心真实上报被自动排除', async (): Promise<void> => {
    const tracker = new Tracker();
    expect(tracker.use(new NetworkPlugin()).ok).toBe(true);
    expect(tracker.init({ appId: 'network-test', reportUrl: '/collect', sampleRate: 1 }).ok).toBe(
      true,
    );
    await fetch('/business');
    const result = await tracker.flush();
    expect(result.sent).toBe(1);
    expect((await tracker.flush()).sent).toBe(0);
    await tracker.close();
  });
  it('第三方将参数转成 Request 后，Tracker 连续 flush 不产生自上报', async (): Promise<void> => {
    // 失败响应为回归时的自上报循环设限，避免缺陷造成测试无限等待。
    const transport = vi
      .fn(async (): Promise<Response> => new Response('', { status: 503 }))
      .mockResolvedValueOnce(new Response())
      .mockResolvedValueOnce(new Response());
    vi.stubGlobal('fetch', transport);
    const tracker = new Tracker();
    tracker.use(new NetworkPlugin());
    tracker.init({ appId: 'normalized-request', reportUrl: '/collect', sampleRate: 1 });
    const previous = fetch;
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      previous(new Request(input, init));
    try {
      await fetch('/business');
      expect(await tracker.flush()).toEqual({ success: true, sent: 1 });
      expect(await tracker.flush()).toEqual({ success: true, sent: 0 });
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      await tracker.close();
    }
  });
  it('多个内部端点和同端点并发独立释放，结束后正常业务请求仍可采集', async (): Promise<void> => {
    const responses: Array<(response: Response) => void> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (): Promise<Response> =>
          new Promise((resolve): void => {
            responses.push(resolve);
          }),
      ),
    );
    const events = install();
    const previous = fetch;
    globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      previous(new Request(input, init));
    const signal = new AbortController().signal;
    const first = sendBatch({ appId: 'one', reportUrl: '/collect-a' }, [], signal);
    const second = sendBatch({ appId: 'two', reportUrl: '/collect-a' }, [], signal);
    const third = sendBatch({ appId: 'three', reportUrl: '/collect-b' }, [], signal);
    responses[0]?.(new Response());
    await first;
    const overlap = fetch('/collect-a');
    responses[3]?.(new Response());
    await overlap;
    responses[1]?.(new Response());
    responses[2]?.(new Response());
    await Promise.all([second, third]);
    expect(events).toHaveLength(0);
    const business = fetch('/collect-a');
    responses[4]?.(new Response());
    await business;
    expect(events).toHaveLength(1);
  });
  it('内部端点按规范化地址计数且重复释放不影响其他请求', (): void => {
    const first = registerInternalRequest('/registry#one');
    const second = registerInternalRequest(new URL('/registry#two', document.baseURI).href);
    expect(isInternalRequest('/registry#three')).toBe(true);
    first();
    first();
    expect(isInternalRequest('/registry')).toBe(true);
    second();
    expect(isInternalRequest('/registry')).toBe(false);
    expect((): void => registerInternalRequest('http://%')()).not.toThrow();
    expect(isInternalRequest('http://%')).toBe(false);
  });
  it('取消时即使第三方 fetch 不结算，也立即释放内部端点', async (): Promise<void> => {
    let finish: ((response: Response) => void) | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (): Promise<Response> =>
          new Promise((resolve): void => {
            finish = resolve;
          }),
      ),
    );
    const controller = new AbortController();
    const request = sendBatch(
      { appId: 'cancel', reportUrl: '/cancelled-collector' },
      [],
      controller.signal,
    );
    expect(isInternalRequest('/cancelled-collector')).toBe(true);
    controller.abort();
    expect(isInternalRequest('/cancelled-collector')).toBe(false);
    finish?.(new Response());
    await request;
  });
  it.each(['timeout', 'cancel'])(
    '核心 %s 后延迟进入 fetch 包装层的 Request 不会重新采集，同 URL 业务请求仍可采集',
    async (mode: string): Promise<void> => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
          const request = new Request(input, init);
          if (request.signal.aborted) throw request.signal.reason;
          return new Response();
        }),
      );
      const events = install();
      const previous = fetch;
      let resume: () => void = (): void => undefined;
      const gate = new Promise<void>((resolve): void => {
        resume = resolve;
      });
      const forwarded: Promise<Response>[] = [];
      globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const response = gate.then((): Promise<Response> => previous(new Request(input, init)));
        forwarded.push(response);
        return response;
      };
      const tracker = new Tracker();
      tracker.init({ appId: 'late-request', reportUrl: '/late-collector', sampleRate: 1 });
      tracker.report({ event_type: 'seed' });
      const cancel = new AbortController();
      const operation = tracker.flush(25, cancel.signal);
      try {
        if (mode === 'cancel') cancel.abort();
        else await vi.advanceTimersByTimeAsync(30);
        expect((await operation).error?.code).toBe(mode === 'cancel' ? 'ABORTED' : 'TIMEOUT');
        expect(isInternalRequest('/late-collector')).toBe(false);
        await previous('/late-collector');
        expect(events).toHaveLength(1);
        resume();
        await Promise.allSettled(forwarded);
        expect(events).toHaveLength(1);
        expect(events[0]?.['outcome']).toBe('success');
      } finally {
        resume();
        await tracker.close({ flush: false });
        await Promise.allSettled(forwarded);
      }
    },
  );
  it.each(['http_error', 'rejection', 'sync_throw'])(
    '内部请求 %s 后释放端点登记',
    async (failure: string): Promise<void> => {
      const fail = (): Promise<Response> => {
        if (failure === 'sync_throw') throw new Error('sync');
        return failure === 'rejection'
          ? Promise.reject(new TypeError('offline'))
          : Promise.resolve(new Response('', { status: 503 }));
      };
      vi.stubGlobal('fetch', vi.fn(fail));
      expect(
        (
          await sendBatch(
            { appId: 'failure', reportUrl: '/failed-collector' },
            [],
            new AbortController().signal,
          )
        ).ok,
      ).toBe(false);
      expect(isInternalRequest('/failed-collector')).toBe(false);
    },
  );
  it('宿主拒绝共享登记时安全降级，不影响请求发送', (): void => {
    const key = Symbol.for('jasw.tracker.internal-endpoints');
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, {
      configurable: true,
      get: (): never => {
        throw new Error('unavailable');
      },
    });
    try {
      expect((): void => registerInternalRequest('/unavailable')()).not.toThrow();
      expect(isInternalRequest('/unavailable')).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
});
