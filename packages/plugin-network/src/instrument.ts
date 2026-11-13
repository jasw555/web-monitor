import { isInternalAbort, isInternalRequest } from '@jasw/tracker-sdk-utils';
import type { Completion, RequestResult, Subscriber } from './types';

/** 与 core 约定的本地标记，不会成为 HTTP header。 */
const INTERNAL = Symbol.for('jasw.tracker.internal-request');
const subscribers = new Set<Subscriber>();
let restore: (() => void) | undefined;

function begin(url: string, method: string, transport: 'fetch' | 'xhr'): Completion {
  if (isInternalRequest(url)) return (): void => undefined;
  const completions: Completion[] = [];
  for (const subscriber of subscribers) {
    try {
      const complete = subscriber({ url, method, transport });
      if (complete) completions.push(complete);
    } catch {
      /* 不影响业务请求。 */
    }
  }
  return (result: RequestResult): void => {
    for (const complete of completions) {
      try {
        complete(result);
      } catch {
        /* 隔离监控回调。 */
      }
    }
  };
}

function resultForStatus(status: number): RequestResult {
  if (status === 408 || status === 504)
    return { outcome: 'timeout', status, reason: 'http_timeout' };
  if (status >= 400) return { outcome: 'http_error', status };
  return { outcome: status === 0 ? 'opaque' : 'success', status };
}

function errorName(value: unknown): string {
  return typeof value === 'object' &&
    value !== null &&
    'name' in value &&
    typeof value.name === 'string'
    ? value.name
    : '';
}

function patchFetch(): () => void {
  const original = globalThis.fetch;
  if (typeof original !== 'function') return (): void => undefined;
  let active = true;
  const wrapper: typeof fetch = function (
    this: unknown,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    let complete: Completion = (): void => undefined;
    let signal: AbortSignal | null | undefined;
    try {
      if (active && !(init && Reflect.get(init, INTERNAL) === true)) {
        const request =
          typeof Request !== 'undefined' && input instanceof Request ? input : undefined;
        signal = init?.signal === undefined ? request?.signal : init.signal;
        if (!(signal?.aborted && isInternalAbort(signal.reason))) {
          complete = begin(
            request?.url ?? String(input),
            init?.method ?? request?.method ?? 'GET',
            'fetch',
          );
        }
      }
    } catch {
      /* 无法读取参数时仍原样发送。 */
    }
    const classify = (cause: unknown): RequestResult => {
      if (
        errorName(cause) === 'TimeoutError' ||
        (signal?.aborted && errorName(signal.reason) === 'TimeoutError')
      )
        return { outcome: 'timeout', status: 0, reason: 'client_timeout' };
      if (signal?.aborted || errorName(cause) === 'AbortError')
        return { outcome: 'aborted', status: 0 };
      return { outcome: 'network_error', status: 0 };
    };
    try {
      return Reflect.apply(original, this, [input, init]).then(
        (response: Response): Response => {
          complete(resultForStatus(response.status));
          return response;
        },
        (cause: unknown): never => {
          complete(classify(cause));
          throw cause;
        },
      );
    } catch (cause: unknown) {
      complete(classify(cause));
      throw cause;
    }
  };
  try {
    globalThis.fetch = wrapper;
  } catch {
    return (): void => undefined;
  }
  return (): void => {
    active = false;
    if (globalThis.fetch === wrapper) globalThis.fetch = original;
  };
}

function patchXhr(): () => void {
  if (typeof XMLHttpRequest === 'undefined') return (): void => undefined;
  const prototype = XMLHttpRequest.prototype;
  const originalOpen = prototype.open;
  const originalSend = prototype.send;
  interface XhrRequest {
    readonly method: string;
    readonly url: string | URL;
    finish?: Completion;
  }
  const requests = new WeakMap<XMLHttpRequest, XhrRequest>();
  const inFlight = new Set<() => void>();
  let active = true;
  const open: typeof prototype.open = function (
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
    async = true,
    username?: string | null,
    password?: string | null,
  ): void {
    if (!active) {
      Reflect.apply(originalOpen, this, [method, url, async, username, password]);
      return;
    }
    const previous = requests.get(this);
    const result: RequestResult =
      this.readyState === 4 ? resultForStatus(this.status) : { outcome: 'aborted', status: 0 };
    const request: XhrRequest = { method, url };
    // 原生 open 会同步派发 OPENED；业务可在其中 send，因此先切换请求代次。
    requests.set(this, request);
    try {
      Reflect.apply(originalOpen, this, [method, url, async, username, password]);
    } catch (cause: unknown) {
      if (requests.get(this) === request) {
        if (previous) requests.set(this, previous);
        else requests.delete(this);
      }
      throw cause;
    }
    // 合法重开会终止进行中的请求，但浏览器不保证派发 abort。
    previous?.finish?.(result);
  };
  const send: typeof prototype.send = function (
    this: XMLHttpRequest,
    body?: Document | XMLHttpRequestBodyInit | null,
  ): void {
    const request = active ? requests.get(this) : undefined;
    if (!request || request.finish) {
      Reflect.apply(originalSend, this, [body]);
      return;
    }
    let complete: Completion = (): void => undefined;
    try {
      complete = begin(String(request.url), request.method, 'xhr');
    } catch {
      // 采集信息解析失败时仍继续调用原生 send。
    }
    let finished = false;
    const listeners: Array<[string, EventListener]> = [];
    const detach = (): void => {
      for (const [type, listener] of listeners) {
        try {
          this.removeEventListener(type, listener, true);
        } catch {
          /* 继续释放其余监听。 */
        }
      }
      inFlight.delete(detach);
      delete request.finish;
    };
    inFlight.add(detach);
    const finish = (result: RequestResult): void => {
      if (finished) return;
      finished = true;
      detach();
      complete(result);
    };
    request.finish = finish;
    try {
      for (const type of ['readystatechange', 'load', 'error', 'timeout', 'abort']) {
        const listener: EventListener = (): void => {
          if (requests.get(this) !== request || this.readyState !== 4) return;
          // DONE 的成功状态先于业务回调保存；状态 0 等终结事件区分取消和超时。
          if (type === 'readystatechange') {
            if (this.status !== 0) finish(resultForStatus(this.status));
            return;
          }
          finish(
            type === 'load'
              ? resultForStatus(this.status)
              : {
                  outcome:
                    type === 'error' ? 'network_error' : type === 'abort' ? 'aborted' : 'timeout',
                  status: 0,
                  ...(type === 'timeout' ? { reason: 'client_timeout' } : {}),
                },
          );
        };
        this.addEventListener(type, listener, true);
        listeners.push([type, listener]);
      }
    } catch {
      detach();
    }
    try {
      Reflect.apply(originalSend, this, [body]);
    } catch (cause: unknown) {
      finish({ outcome: 'network_error', status: 0 });
      throw cause;
    }
  };
  try {
    prototype.open = open;
    prototype.send = send;
  } catch {
    if (prototype.open === open) prototype.open = originalOpen;
    return (): void => undefined;
  }
  return (): void => {
    active = false;
    for (const detach of inFlight) detach();
    if (prototype.open === open) prototype.open = originalOpen;
    if (prototype.send === send) prototype.send = originalSend;
  };
}

/** 同一 realm 共用包装器，每次 apply 保持独立订阅和清理。 */
export function subscribe(subscriber: Subscriber): () => void {
  if (subscribers.size === 0) {
    const cleanups = [patchFetch(), patchXhr()];
    restore = (): void => {
      for (const cleanup of cleanups) {
        try {
          cleanup();
        } catch {
          /* 不覆盖第三方包装器。 */
        }
      }
    };
  }
  subscribers.add(subscriber);
  return (): void => {
    subscribers.delete(subscriber);
    if (subscribers.size === 0) {
      restore?.();
      restore = undefined;
    }
  };
}
