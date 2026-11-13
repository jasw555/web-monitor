import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Tracker } from '../../core/src/index';
import type { PluginContext } from '../../core/src/types';

function createTracker(): Tracker {
  const tracker = new Tracker();
  tracker.use({
    name: 'final-metric',
    apply(context: PluginContext): () => void {
      return (): void => {
        context.report({ event_type: 'final_metric' });
      };
    },
  });
  tracker.init({
    appId: 'privacy-review',
    reportUrl: 'https://collector.test/events',
    sampleRate: 1,
    persistQueue: true,
  });
  tracker.report({ event_type: 'pending' });
  return tracker;
}

describe('隐私撤回关闭', () => {
  beforeEach((): void => {
    vi.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (): Promise<Response> => new Response(null, { status: 204 })),
    );
  });

  afterEach((): void => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('丢弃队列和 cleanup 最终事件，移除当前实例的离线数据', async (): Promise<void> => {
    const tracker = createTracker();
    await tracker.close({ flush: false });
    expect(fetch).not.toHaveBeenCalled();
    expect(tracker.report({ event_type: 'after-withdrawal' }).ok).toBe(false);
    const snapshots = Object.keys(localStorage).filter((key: string): boolean =>
      key.startsWith('_tracker_queue_v2_'),
    );
    expect(snapshots).toEqual([]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('正常关闭仍提交已入队事件与最终指标，兼容数字超时参数', async (): Promise<void> => {
    const tracker = createTracker();
    await tracker.close(1000);
    expect(fetch).toHaveBeenCalledTimes(1);
    const init: unknown = vi.mocked(fetch).mock.calls[0]?.[1];
    expect(init).toEqual(
      expect.objectContaining({ body: expect.stringContaining('final_metric') }),
    );
  });

  it('撤回可中止正在正常关闭的请求，重复关闭复用 Promise', async (): Promise<void> => {
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        signal = init?.signal;
        // 模拟忽略取消且不会自行完成的宿主，关闭仍应及时释放。
        return new Promise<Response>((): void => undefined);
      }),
    );
    const tracker = createTracker();
    const closing = tracker.close();
    const discarded = tracker.close({ flush: false });
    expect(discarded).toBe(closing);
    expect(signal?.aborted).toBe(true);
    await discarded;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('cleanup 重入撤回不会继续补报或启动最终请求', async (): Promise<void> => {
    const tracker = createTracker();
    tracker.use({
      name: 'withdraw-in-cleanup',
      apply(): () => void {
        return (): void => {
          void tracker.close({ flush: false });
        };
      },
    });
    await tracker.close();
    expect(fetch).not.toHaveBeenCalled();
  });
});
