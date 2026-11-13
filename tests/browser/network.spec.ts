import { expect, test } from '@playwright/test';
import { openFixture, receivedRequests } from './support';

test.beforeEach(async ({ page, request }): Promise<void> => openFixture(page, request));

test('真实 XHR 在 load 内重开时保留两次响应的状态', async ({ page }): Promise<void> => {
  const statuses = await page.evaluate(async (): Promise<number[]> => {
    window.sdk.install(new window.sdk.NetworkPlugin());
    return new Promise((resolve, reject): void => {
      const xhr = new XMLHttpRequest();
      const observed: number[] = [];
      xhr.addEventListener('error', (): void => reject(new Error('本地 XHR 失败')));
      xhr.addEventListener('load', (): void => {
        observed.push(xhr.status);
        if (observed.length === 1) {
          xhr.open('GET', '/__test__/api/second');
          xhr.send();
        } else resolve(observed);
      });
      xhr.open('GET', '/__test__/api/first');
      xhr.send();
    });
  });
  expect(statuses).toEqual([200, 202]);
  const events = await page.evaluate(() =>
    window.sdk.events.filter((event) => event.event_type === 'network'),
  );
  expect(events.map((event) => event.payload?.['status_code'])).toEqual([200, 202]);
  expect(events.map((event) => event.payload?.['outcome'])).toEqual(['success', 'success']);
  expect(events[0]?.payload?.['url']).toContain('/api/first');
  expect(events[1]?.payload?.['url']).toContain('/api/second');
});

test('真实 XHR 进行中重开终结旧请求且不遗留慢请求计时器', async ({ page }): Promise<void> => {
  await page.evaluate(async (): Promise<void> => {
    window.sdk.install(
      new window.sdk.NetworkPlugin({ slowThresholdMs: 50, unresponsiveThresholdMs: 100 }),
    );
    await new Promise<void>((resolve, reject): void => {
      const xhr = new XMLHttpRequest();
      xhr.addEventListener('load', (): void => resolve());
      xhr.addEventListener('error', (): void => reject(new Error('本地 XHR 失败')));
      xhr.open('GET', '/__test__/api/slow');
      xhr.send();
      xhr.open('GET', '/__test__/api/second');
      xhr.send();
    });
  });
  // 等待两个观察周期，确认旧请求未产生 slow/unresponsive 事件。
  await page.waitForTimeout(150);
  const events = await page.evaluate(() =>
    window.sdk.events.filter((event) => event.event_type === 'network'),
  );
  expect(events).toHaveLength(2);
  expect(events.map((event) => event.payload?.['outcome'])).toEqual(['aborted', 'success']);
  expect(events.map((event) => event.payload?.['phase'])).toEqual(['complete', 'complete']);
});

test('Tracker 上报经过 new Request 包装后不递归采集自身请求', async ({
  page,
  request,
}): Promise<void> => {
  const results = await page.evaluate(async () => {
    const tracker = new window.sdk.Tracker();
    tracker.use(new window.sdk.NetworkPlugin());
    tracker.init({ appId: 'browser-network', reportUrl: '/__test__/collect', sampleRate: 1 });
    const previous = window.fetch;
    window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
      previous(new Request(input, init));
    try {
      await fetch('/__test__/api/first');
      return { first: await tracker.flush(), second: await tracker.flush() };
    } finally {
      await tracker.close({ flush: false });
    }
  });
  expect(results.first).toEqual({ success: true, sent: 1 });
  expect(results.second).toEqual({ success: true, sent: 0 });
  const requests = await receivedRequests(request);
  expect(requests).toHaveLength(1);
  expect(requests[0]?.body).toContain('/__test__/api/first');
  expect(requests[0]?.body).not.toContain('"url":"http://127.0.0.1:4179/__test__/collect"');
});

for (const mode of ['timeout', 'cancel'] as const) {
  test(`真实 Request 克隆保留 ${mode} 原因，延迟进入的 SDK 请求不会被采集`, async ({
    page,
    request,
  }): Promise<void> => {
    const result = await page.evaluate(async (failure: 'timeout' | 'cancel') => {
      window.sdk.install(new window.sdk.NetworkPlugin());
      const tracker = new window.sdk.Tracker();
      tracker.init({ appId: 'late-native-request', reportUrl: '/__test__/collect', sampleRate: 1 });
      const previous = window.fetch;
      let resume: () => void = (): void => undefined;
      const gate = new Promise<void>((resolve): void => {
        resume = resolve;
      });
      const forwarded: Promise<Response>[] = [];
      window.fetch = (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const response = gate.then((): Promise<Response> => previous(new Request(input, init)));
        forwarded.push(response);
        return response;
      };
      const cancel = new AbortController();
      tracker.report({ event_type: 'cancelled_internal' });
      const pending = tracker.flush(failure === 'timeout' ? 25 : 5000, cancel.signal);
      try {
        if (failure === 'cancel') cancel.abort();
        const outcome = await pending;
        // 端点登记释放后，同一 URL 的业务请求仍应产生网络事件。
        await previous('/__test__/collect', { method: 'POST', body: 'same-url-business' });
        resume();
        await Promise.allSettled(forwarded);
        return { code: outcome.error?.code, events: window.sdk.events };
      } finally {
        resume();
        await tracker.close({ flush: false });
      }
    }, mode);
    expect(result.code).toBe(mode === 'timeout' ? 'TIMEOUT' : 'ABORTED');
    expect(result.events).toHaveLength(1);
    expect(result.events[0]?.payload?.['outcome']).toBe('success');
    const captured = await receivedRequests(request);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.body).toBe('same-url-business');
  });
}
