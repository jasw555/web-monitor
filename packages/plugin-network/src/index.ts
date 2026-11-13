import { filterUrl, generateUUID } from '@jasw/tracker-sdk-utils';
import { subscribe } from './instrument';
import type {
  Completion,
  NetworkPluginOptions,
  PluginContext,
  RequestInfoSnapshot,
  RequestResult,
} from './types';
export type { NetworkPluginOptions, RequestOutcome } from './types';

/** 观察业务请求，不设置业务超时，不读取请求体或响应体。 */
export class NetworkPlugin {
  public readonly name = 'network';
  public constructor(private readonly options: NetworkPluginOptions = {}) {}

  public apply(context: PluginContext): () => void {
    const slow = this.options.slowThresholdMs ?? 3000;
    const unresponsive = this.options.unresponsiveThresholdMs ?? 15000;
    if (
      !Number.isFinite(slow) ||
      slow <= 0 ||
      !Number.isFinite(unresponsive) ||
      unresponsive <= slow
    )
      throw new Error('无响应阈值必须大于慢请求阈值，且均为有限正数');
    const ignores = [...(this.options.ignoreUrls ?? [])];
    const pending = new Set<() => void>();
    let active = true;
    const remove = subscribe((request: RequestInfoSnapshot): Completion | undefined => {
      const url = new URL(
        request.url,
        typeof location === 'undefined' ? 'http://localhost' : location.href,
      );
      if (
        !/^https?:$/.test(url.protocol) ||
        ignores.some((rule: string | RegExp): boolean =>
          typeof rule === 'string'
            ? url.href.includes(rule)
            : new RegExp(rule.source, rule.flags.replace(/[gy]/g, '')).test(url.href),
        )
      )
        return undefined;
      url.username = '';
      url.password = '';
      const requestId = generateUUID();
      const startedAt = Date.now();
      const start = performance.now();
      let finished = false;
      const emit = (phase: string, result: RequestResult): void => {
        if (!active) return;
        try {
          context.report({
            event_type: 'network',
            payload: {
              request_id: requestId,
              url: filterUrl(url.href),
              method: request.method.toUpperCase(),
              transport: request.transport,
              started_at: startedAt,
              duration_ms: Math.max(0, performance.now() - start),
              phase,
              outcome: result.outcome,
              status_code: result.status,
              slow_threshold_ms: slow,
              unresponsive_threshold_ms: unresponsive,
              timing_scope: request.transport === 'fetch' ? 'response_headers' : 'request_end',
              ...(result.reason ? { reason: result.reason } : {}),
            },
          });
        } catch {
          /* 采集失败不会改变业务的成功或失败。 */
        }
      };
      const slowTimer = setTimeout(
        (): void => emit('slow', { outcome: 'pending', status: 0 }),
        slow,
      );
      const stalledTimer = setTimeout(
        (): void => emit('unresponsive', { outcome: 'pending', status: 0 }),
        unresponsive,
      );
      const cleanup = (): void => {
        clearTimeout(slowTimer);
        clearTimeout(stalledTimer);
        pending.delete(cleanup);
      };
      pending.add(cleanup);
      return (result: RequestResult): void => {
        if (finished) return;
        finished = true;
        cleanup();
        emit('complete', result);
      };
    });
    return (): void => {
      active = false;
      remove();
      for (const cleanup of pending) cleanup();
    };
  }
}
