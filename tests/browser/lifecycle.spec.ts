import { expect, test } from '@playwright/test';
import { openFixture, receivedRequests } from './support';

test.beforeEach(async ({ page, request }): Promise<void> => openFixture(page, request));

test('close({ flush:false }) 阻止最终采集、清除缓存，后续导航也不发送', async ({
  page,
  request,
}): Promise<void> => {
  const result = await page.evaluate(async () => {
    const tracker = new window.sdk.Tracker();
    tracker.use(new window.sdk.PerformancePlugin());
    tracker.use({
      name: 'cleanup-privacy',
      apply(context): () => void {
        return (): void => {
          context.report({ event_type: 'private_cleanup' });
        };
      },
    });
    tracker.init({
      appId: 'browser-privacy',
      reportUrl: '/__test__/collect',
      sampleRate: 1,
      persistQueue: true,
    });
    tracker.report({ event_type: 'private_pending' });
    await tracker.close({ flush: false });
    const closed = await tracker.flush();
    return {
      closed: { success: closed.success, code: closed.error?.code },
      storage: Object.keys(localStorage)
        .map((key: string): string => localStorage.getItem(key) ?? '')
        .join(' '),
    };
  });
  expect(result.closed.success).toBe(false);
  expect(result.closed.code).toBe('SDK_CLOSED');
  expect(result.storage).not.toContain('private_pending');
  expect(result.storage).not.toContain('private_cleanup');
  await page.goto('/__test__/next');
  expect(await receivedRequests(request)).toHaveLength(0);
});

test('真实导航触发隐藏和 pagehide，隐藏时排队的事件通过 Beacon 上报', async ({
  page,
  request,
}): Promise<void> => {
  await page.evaluate((): void => {
    const tracker = new window.sdk.Tracker();
    const lifecycle: Array<{ type: string; trusted: boolean; visibility: string }> = [];
    const record = (event: Event): void => {
      lifecycle.push({
        type: event.type,
        trusted: event.isTrusted,
        visibility: document.visibilityState,
      });
      sessionStorage.setItem('nativeLifecycle', JSON.stringify(lifecycle));
      if (event.type === 'visibilitychange' && document.visibilityState === 'hidden') {
        tracker.report({ event_type: 'navigation_pending' });
      }
    };
    document.addEventListener('visibilitychange', record);
    window.addEventListener('pagehide', record);
    tracker.init({ appId: 'browser-navigation', reportUrl: '/__test__/collect', sampleRate: 1 });
    const button = document.createElement('button');
    button.textContent = '离开当前页面';
    button.addEventListener('click', (): void => {
      location.assign('/__test__/next');
    });
    document.body.append(button);
  });
  await page.getByRole('button', { name: '离开当前页面' }).click();
  await page.waitForURL('**/__test__/next');
  await expect.poll(async (): Promise<number> => (await receivedRequests(request)).length).toBe(1);
  const captured = await receivedRequests(request);
  expect(captured[0]?.body).toContain('navigation_pending');
  expect(captured[0]?.contentType).toContain('text/plain');
  const lifecycle: unknown = await page.evaluate((): unknown =>
    JSON.parse(sessionStorage.getItem('nativeLifecycle') ?? '[]'),
  );
  expect(lifecycle).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: 'visibilitychange', trusted: true, visibility: 'hidden' }),
      expect.objectContaining({ type: 'pagehide', trusted: true }),
    ]),
  );
});

test('普通 fetch 未收到 ACK 时，hidden 新事件独立经 Beacon 到达', async ({
  page,
  request,
}, testInfo): Promise<void> => {
  await request.post('/__test__/hold-first');
  await page.evaluate((): void => {
    const tracker = new window.sdk.Tracker();
    tracker.init({ appId: 'browser-inflight', reportUrl: '/__test__/collect', sampleRate: 1 });
    tracker.report({ event_type: 'inflight_head' });
    void tracker.flush(10_000);
    document.addEventListener('visibilitychange', (event: Event): void => {
      if (document.visibilityState === 'hidden') {
        const result = tracker.report({ event_type: 'hidden_tail' });
        sessionStorage.setItem(
          'hidden-tail-result',
          JSON.stringify({ ok: result.ok, trusted: event.isTrusted }),
        );
      }
    });
    const button = document.createElement('button');
    button.textContent = '在请求期间离开';
    button.addEventListener('click', (): void => location.assign('/__test__/next'));
    document.body.append(button);
  });
  await expect.poll(async (): Promise<number> => (await receivedRequests(request)).length).toBe(1);
  expect((await receivedRequests(request))[0]?.contentType).toContain('application/json');
  expect(await (await request.get('/__test__/held-state')).json()).toMatchObject({
    held: true,
    acknowledged: false,
  });
  await page.getByRole('button', { name: '在请求期间离开' }).click();
  await page.waitForURL('**/__test__/next');
  // 首批响应保持挂起；3 秒观察窗口短于 10 秒 flush 超时。
  try {
    await expect
      .poll(
        async (): Promise<boolean> =>
          (await receivedRequests(request)).some(
            (item) => item.contentType.includes('text/plain') && item.body.includes('hidden_tail'),
          ),
        { timeout: 3000 },
      )
      .toBe(true);
  } finally {
    const evidence = {
      received: await receivedRequests(request),
      hiddenReport: await page.evaluate(() => sessionStorage.getItem('hidden-tail-result')),
      held: await (await request.get('/__test__/held-state')).json(),
    };
    await testInfo.attach('hidden-inflight-evidence.json', {
      body: JSON.stringify(evidence, null, 2),
      contentType: 'application/json',
    });
  }
  const tail = (await receivedRequests(request)).find((item) =>
    item.contentType.includes('text/plain'),
  );
  expect(tail?.body).toContain('hidden_tail');
  expect(tail?.body).not.toContain('inflight_head');
  expect(await (await request.get('/__test__/held-state')).json()).toMatchObject({
    held: true,
    acknowledged: false,
  });
});
