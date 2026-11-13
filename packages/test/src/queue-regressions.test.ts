import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { err, ok, toTrackerError, type TrackerError } from '../../core/src/errors';
import { QueueManager, type QueueManagerOptions } from '../../core/src/queue';
import type { ReportEvent, Result, StorageLike } from '../../core/src/types';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let settle: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: (value: T): void => settle?.(value) };
}

function memoryStorage(): StorageLike {
  const values = new Map<string, string>();
  return {
    get length(): number {
      return values.size;
    },
    getItem: (key: string): string | null => values.get(key) ?? null,
    key: (index: number): string | null => [...values.keys()][index] ?? null,
    setItem: (key: string, value: string): void => {
      values.set(key, value);
    },
    removeItem: (key: string): void => {
      values.delete(key);
    },
  };
}

function queueEvent(index: number): ReportEvent {
  return {
    event_id: `event-${index}`,
    app_id: 'regression-app',
    event_type: 'test',
    timestamp: index,
    device_id: 'device',
    session_id: 'session',
    page_url: 'https://example.test/',
    sdk_version: '0.1.2',
    tags: {},
    extra: {},
    payload: { index },
  };
}

function readPersistedSnapshot(storage: StorageLike): unknown {
  for (let index = 0; index < (storage.length ?? 0); index += 1) {
    const key = storage.key?.(index);
    if (key?.startsWith('_tracker_queue_v2_')) {
      const value = storage.getItem(key);
      if (value) return JSON.parse(value);
    }
  }
  return null;
}

describe('队列隐藏刷新与即时持久化回归', () => {
  const queues: QueueManager[] = [];

  function createQueue(
    sendBatch: QueueManagerOptions['sendBatch'],
    storage: StorageLike = memoryStorage(),
    persist = false,
  ): QueueManager {
    const queue = new QueueManager({ appId: 'regression-app', persist, storage, sendBatch });
    queues.push(queue);
    return queue;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    vi.stubGlobal('cancelIdleCallback', undefined);
  });

  afterEach(() => {
    for (const queue of queues.splice(0)) queue.dispose();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('隐藏事件的较晚监听器入队后自行发送尾批次，不等待普通请求或定时器', async () => {
    const initial = deferred<Result<void, TrackerError>>();
    const send = vi.fn<QueueManagerOptions['sendBatch']>((_events, _signal, preferBeacon) =>
      preferBeacon ? Promise.resolve(ok(undefined)) : initial.promise,
    );
    const queue = createQueue(send);
    queue.add(queueEvent(0));
    const ordinary = queue.flush();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    // 模拟 core 监听器的微任务先执行，此时晚注册监听器还没有提交最终事件。
    await expect(queue.flush(3000, undefined, true)).resolves.toEqual({ success: true, sent: 0 });
    queue.add(queueEvent(1));
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[2]).toBe(true);
    expect(send.mock.calls[1]?.[0].map((event) => event.event_id)).toEqual(['event-1']);
    initial.resolve(ok(undefined));
    await expect(ordinary).resolves.toEqual({ success: true, sent: 1 });
  });

  it('隐藏页面的插件事务仅在提交后发送，回滚不会发出事务中的事件', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const send = vi.fn<QueueManagerOptions['sendBatch']>(async () => ok(undefined));
    const queue = createQueue(send);
    const failed = queue.beginTransaction();
    queue.add(queueEvent(0));
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    queue.rollbackTransaction(failed);
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    queue.beginTransaction();
    queue.add(queueEvent(1));
    expect(send).not.toHaveBeenCalled();
    queue.commitTransaction();
    expect(send).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0].map((event) => event.event_id)).toEqual(['event-1']);
    expect(send.mock.calls[0]?.[2]).toBe(true);
  });

  it('隐藏页面恢复缓存仍不在构造中发请求，构造后立即关闭会取消待调度发送', async () => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const send = vi.fn<QueueManagerOptions['sendBatch']>(async () => ok(undefined));
    const storage = memoryStorage();
    storage.setItem('_tracker_queue_regression-app', JSON.stringify([queueEvent(0)]));
    const first = createQueue(send, storage, true);
    expect(send).not.toHaveBeenCalled();
    first.dispose();
    await Promise.resolve();
    expect(send).not.toHaveBeenCalled();
    createQueue(send, storage, true);
    expect(send).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[2]).toBe(true);
  });

  it('普通请求未响应时立即以 Beacon 偏好发送尾批次，两个通道各自统计 sent', async () => {
    const initial = deferred<Result<void, TrackerError>>();
    const send = vi.fn<QueueManagerOptions['sendBatch']>((_events, _signal, preferBeacon) =>
      preferBeacon ? Promise.resolve(ok(undefined)) : initial.promise,
    );
    const queue = createQueue(send);
    queue.add(queueEvent(0));
    const ordinary = queue.flush();
    for (let index = 1; index <= 12; index += 1) queue.add(queueEvent(index));

    const hidden = queue.flush(3000, undefined, true);
    expect(hidden).not.toBe(ordinary);
    expect(send.mock.calls[1]?.[0].map((event) => event.event_id)).toEqual(
      Array.from({ length: 10 }, (_value, index) => `event-${index + 1}`),
    );
    expect(send.mock.calls[1]?.[2]).toBe(true);
    await expect(hidden).resolves.toEqual({ success: true, sent: 12 });
    expect(send).toHaveBeenCalledTimes(3);
    expect(send.mock.calls[0]?.[1].aborted).toBe(false);
    await expect(queue.flush(3000, undefined, true)).resolves.toEqual({ success: true, sent: 0 });
    initial.resolve(ok(undefined));
    await expect(ordinary).resolves.toEqual({ success: true, sent: 1 });
    await expect(queue.flush()).resolves.toEqual({ success: true, sent: 0 });
  });

  it('普通请求先结束时等待隐藏尾批次，期间不会重复发送同一事件', async () => {
    const initial = deferred<Result<void, TrackerError>>();
    const tail = deferred<Result<void, TrackerError>>();
    const send = vi.fn<QueueManagerOptions['sendBatch']>((_events, _signal, preferBeacon) =>
      preferBeacon ? tail.promise : initial.promise,
    );
    const queue = createQueue(send);
    queue.add(queueEvent(0));
    const ordinary = queue.flush();
    queue.add(queueEvent(1));
    const hidden = queue.flush(3000, undefined, true);
    expect(queue.flush(3000, undefined, true)).toBe(hidden);
    initial.resolve(ok(undefined));
    await Promise.resolve();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(2);
    tail.resolve(ok(undefined));
    await expect(hidden).resolves.toEqual({ success: true, sent: 1 });
    await expect(ordinary).resolves.toEqual({ success: true, sent: 1 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('隐藏尾批次失败后由普通通道继续发送，成功数量不重复计算', async () => {
    const initial = deferred<Result<void, TrackerError>>();
    const tail = deferred<Result<void, TrackerError>>();
    const send = vi.fn<QueueManagerOptions['sendBatch']>((events, _signal, preferBeacon) => {
      if (preferBeacon) return tail.promise;
      return events[0]?.event_id === 'event-0' ? initial.promise : Promise.resolve(ok(undefined));
    });
    const queue = createQueue(send);
    queue.add(queueEvent(0));
    const ordinary = queue.flush();
    queue.add(queueEvent(1));
    const hidden = queue.flush(3000, undefined, true);
    initial.resolve(ok(undefined));
    tail.resolve(err(toTrackerError('NETWORK_ERROR', 'offline')));
    await expect(hidden).resolves.toMatchObject({ success: false, sent: 0 });
    await expect(ordinary).resolves.toEqual({ success: true, sent: 2 });
    expect(send.mock.calls.map((call) => call[2])).toEqual([false, true, false]);
  });

  it('clear 会取消两个通道，迟到的成功响应不能删除随后加入的新事件', async () => {
    const initial = deferred<Result<void, TrackerError>>();
    const tail = deferred<Result<void, TrackerError>>();
    const send = vi.fn<QueueManagerOptions['sendBatch']>((events, _signal, preferBeacon) => {
      if (preferBeacon) return tail.promise;
      return events[0]?.event_id === 'event-0' ? initial.promise : Promise.resolve(ok(undefined));
    });
    const queue = createQueue(send);
    queue.add(queueEvent(0));
    const ordinary = queue.flush();
    queue.add(queueEvent(1));
    const hidden = queue.flush(3000, undefined, true);
    queue.clear();
    expect(send.mock.calls.every((call) => call[1].aborted)).toBe(true);
    await expect(hidden).resolves.toMatchObject({ success: false, error: { code: 'ABORTED' } });
    queue.add(queueEvent(2));
    tail.resolve(ok(undefined));
    initial.resolve(ok(undefined));
    await expect(ordinary).resolves.toMatchObject({ success: false, sent: 0 });
    await expect(queue.flush()).resolves.toEqual({ success: true, sent: 1 });
    expect(send.mock.calls[2]?.[0].map((event) => event.event_id)).toEqual(['event-2']);
  });

  it('clear(true) 保留双通道未确认的离线快照，迟到响应不会核销保留事件', async () => {
    const initial = deferred<Result<void, TrackerError>>();
    const tail = deferred<Result<void, TrackerError>>();
    const send = vi.fn<QueueManagerOptions['sendBatch']>((events, _signal, preferBeacon) => {
      if (preferBeacon) return tail.promise;
      return events[0]?.event_id === 'event-0' ? initial.promise : Promise.resolve(ok(undefined));
    });
    const storage = memoryStorage();
    const queue = createQueue(send, storage, true);
    queue.add(queueEvent(0));
    const ordinary = queue.flush();
    queue.add(queueEvent(1));
    const hidden = queue.flush(3000, undefined, true);
    queue.clear(true);
    queue.add(queueEvent(2));
    tail.resolve(ok(undefined));
    initial.resolve(ok(undefined));
    await expect(hidden).resolves.toMatchObject({ error: { code: 'ABORTED' } });
    await expect(ordinary).resolves.toMatchObject({ error: { code: 'ABORTED' } });
    expect(readPersistedSnapshot(storage)).toMatchObject({
      events: [queueEvent(0), queueEvent(1), queueEvent(2)],
    });
    await expect(queue.flush()).resolves.toEqual({ success: true, sent: 1 });
    expect(readPersistedSnapshot(storage)).toMatchObject({
      events: [queueEvent(0), queueEvent(1)],
    });
  });

  it('隐藏阶段使用独立超时，超时不会取消普通请求或接受迟到的尾批次成功', async () => {
    const initial = deferred<Result<void, TrackerError>>();
    const tail = deferred<Result<void, TrackerError>>();
    const send = vi.fn<QueueManagerOptions['sendBatch']>((events, _signal, preferBeacon) => {
      if (preferBeacon) return tail.promise;
      return events[0]?.event_id === 'event-0' ? initial.promise : Promise.resolve(ok(undefined));
    });
    const queue = createQueue(send);
    queue.add(queueEvent(0));
    const ordinary = queue.flush(5000);
    queue.add(queueEvent(1));
    const hidden = queue.flush(25, undefined, true);
    await vi.advanceTimersByTimeAsync(25);
    await expect(hidden).resolves.toMatchObject({
      success: false,
      sent: 0,
      error: { code: 'TIMEOUT' },
    });
    expect(send.mock.calls[0]?.[1].aborted).toBe(false);
    expect(send.mock.calls[1]?.[1].aborted).toBe(true);
    tail.resolve(ok(undefined));
    initial.resolve(ok(undefined));
    await expect(ordinary).resolves.toEqual({ success: true, sent: 2 });
    expect(send.mock.calls[2]?.[0].map((event) => event.event_id)).toEqual(['event-1']);
  });

  it('隐藏取消信号只取消尾批次，并拒绝预先取消的隐藏调用', async () => {
    const initial = deferred<Result<void, TrackerError>>();
    const tail = deferred<Result<void, TrackerError>>();
    const send = vi.fn<QueueManagerOptions['sendBatch']>((events, _signal, preferBeacon) => {
      if (preferBeacon) return tail.promise;
      return events[0]?.event_id === 'event-0' ? initial.promise : Promise.resolve(ok(undefined));
    });
    const queue = createQueue(send);
    queue.add(queueEvent(0));
    const ordinary = queue.flush();
    queue.add(queueEvent(1));
    const controller = new AbortController();
    controller.abort();
    await expect(queue.flush(3000, controller.signal, true)).resolves.toMatchObject({
      error: { code: 'ABORTED' },
    });
    expect(send).toHaveBeenCalledTimes(1);
    const activeController = new AbortController();
    const hidden = queue.flush(3000, activeController.signal, true);
    activeController.abort();
    await expect(hidden).resolves.toMatchObject({ error: { code: 'ABORTED' } });
    expect(send.mock.calls[0]?.[1].aborted).toBe(false);
    initial.resolve(ok(undefined));
    tail.resolve(ok(undefined));
    await expect(ordinary).resolves.toEqual({ success: true, sent: 2 });
  });

  it('传输层同步触发外部取消时立即交付取消结果，不等待超时', async () => {
    const controller = new AbortController();
    const send = vi.fn<QueueManagerOptions['sendBatch']>(() => {
      controller.abort();
      return new Promise<Result<void, TrackerError>>(() => undefined);
    });
    const queue = createQueue(send);
    queue.add(queueEvent(0));
    await expect(queue.flush(5000, controller.signal)).resolves.toMatchObject({
      success: false,
      sent: 0,
      error: { code: 'ABORTED' },
    });
    expect(send.mock.calls[0]?.[1].aborted).toBe(true);
  });

  it('普通请求超时后新 flush 仍处理队首，不能误用只统计尾批次的隐藏 Promise', async () => {
    const initial = deferred<Result<void, TrackerError>>();
    const tail = deferred<Result<void, TrackerError>>();
    let attempts = 0;
    const send = vi.fn<QueueManagerOptions['sendBatch']>((_events, _signal, preferBeacon) => {
      if (preferBeacon) return tail.promise;
      attempts += 1;
      return attempts === 1 ? initial.promise : Promise.resolve(ok(undefined));
    });
    const queue = createQueue(send);
    queue.add(queueEvent(0));
    const ordinary = queue.flush(10);
    queue.add(queueEvent(1));
    const hidden = queue.flush(3000, undefined, true);
    await vi.advanceTimersByTimeAsync(10);
    await expect(ordinary).resolves.toMatchObject({ error: { code: 'TIMEOUT' } });
    const retried = queue.flush();
    expect(retried).not.toBe(hidden);
    expect(send).toHaveBeenCalledTimes(2);
    tail.resolve(ok(undefined));
    await expect(hidden).resolves.toEqual({ success: true, sent: 1 });
    await expect(retried).resolves.toEqual({ success: true, sent: 1 });
    expect(send.mock.calls[2]?.[0].map((event) => event.event_id)).toEqual(['event-0']);
    initial.resolve(ok(undefined));
    await expect(queue.flush()).resolves.toEqual({ success: true, sent: 0 });
  });

  it('缓存序列化结果仍在每次 add 返回前落盘，并隔离原对象的后续修改', () => {
    const storage = memoryStorage();
    const queue = createQueue(async () => ok(undefined), storage, true);
    const first: ReportEvent = {
      ...queueEvent(0),
      payload: { content: '中文😀\n"\\[]{}', nested: { value: 'original' } },
    };
    expect(queue.add(first).ok).toBe(true);
    expect(readPersistedSnapshot(storage)).toMatchObject({ events: [first] });
    first.payload.content = 'mutated';
    const second = queueEvent(1);
    expect(queue.add(second).ok).toBe(true);
    expect(readPersistedSnapshot(storage)).toMatchObject({
      events: [{ event_id: 'event-0', payload: { content: '中文😀\n"\\[]{}' } }, second],
    });
  });

  it('逐条持久化只更新队列快照，租约在心跳周期或时间回拨后重新写入', () => {
    vi.setSystemTime(100_000);
    const storage = memoryStorage();
    const writes = vi.spyOn(storage, 'setItem');
    const queue = createQueue(async () => ok(undefined), storage, true);
    for (let index = 0; index < 100; index += 1) queue.add(queueEvent(index));
    const leaseWrites = (): number =>
      writes.mock.calls.filter((call) => call[0].startsWith('_tracker_queue_lease_v2_')).length;
    const snapshotWrites = (): number =>
      writes.mock.calls.filter((call) => call[0].startsWith('_tracker_queue_v2_')).length;
    expect(leaseWrites()).toBe(1);
    expect(snapshotWrites()).toBe(101);
    vi.setSystemTime(131_000);
    queue.add(queueEvent(100));
    expect(leaseWrites()).toBe(2);
    vi.setSystemTime(120_000);
    queue.add(queueEvent(101));
    expect(leaseWrites()).toBe(3);
  });
});
