import { expect, test } from '@playwright/test';
import { openFixture } from './support';

test.beforeEach(async ({ page, request }): Promise<void> => openFixture(page, request));

test('浏览器真实脚本异常在业务覆盖 onerror 后仍被捕获且不重复', async ({ page }): Promise<void> => {
  await page.evaluate((): void => {
    window.sdk.install(new window.sdk.ErrorPlugin());
    window.onerror = (): boolean => {
      window.sdk.businessErrors += 1;
      return true;
    };
    const script = document.createElement('script');
    script.src = '/__test__/throw.js';
    document.head.append(script);
  });
  await expect.poll(() => page.evaluate(() => window.sdk.businessErrors)).toBe(1);
  const errors = await page.evaluate(() =>
    window.sdk.events.filter((event) => event.event_type === 'error'),
  );
  expect(errors).toHaveLength(1);
  expect(errors[0]?.payload?.['message']).toContain('browser-script-error');
  await page.evaluate((): void => {
    window.sdk.cleanup();
    const script = document.createElement('script');
    script.src = '/__test__/throw.js?after-cleanup';
    document.head.append(script);
  });
  await expect.poll(() => page.evaluate(() => window.sdk.businessErrors)).toBe(2);
  expect(
    await page.evaluate(
      () => window.sdk.events.filter((event) => event.event_type === 'error').length,
    ),
  ).toBe(1);
});

test('真实点击遵守深层祖先和开放 Shadow DOM 中的忽略范围', async ({ page }): Promise<void> => {
  await page.evaluate((): void => {
    window.sdk.install(new window.sdk.ActionPlugin());
    const ignored = document.createElement('section');
    ignored.setAttribute('data-monitor-ignore', '');
    document.body.append(ignored);
    let parent = ignored;
    for (let index = 0; index < 80; index += 1) {
      const node = document.createElement('div');
      parent.append(node);
      parent = node;
    }
    const deepButton = document.createElement('button');
    deepButton.textContent = '深层忽略';
    parent.append(deepButton);
    const host = document.createElement('div');
    document.body.append(host);
    const shadow = host.attachShadow({ mode: 'open' });
    const ignoredShadow = document.createElement('section');
    ignoredShadow.setAttribute('data-monitor-ignore', '');
    const shadowButton = document.createElement('button');
    shadowButton.textContent = '影子内部忽略';
    ignoredShadow.append(shadowButton);
    shadow.append(ignoredShadow);
    const normal = document.createElement('button');
    normal.textContent = '正常操作';
    normal.setAttribute('data-monitor-id', 'normal-action');
    document.body.append(normal);
  });
  await page.getByRole('button', { name: '深层忽略' }).click();
  await page.getByRole('button', { name: '影子内部忽略' }).click();
  expect(await page.evaluate(() => window.sdk.events.length)).toBe(0);
  await page.getByRole('button', { name: '正常操作' }).click();
  const events = await page.evaluate(() => window.sdk.events);
  expect(events).toHaveLength(1);
  expect(events[0]?.payload?.['target_monitor_id']).toBe('normal-action');
});

test('原生可信点击和 Event Timing 产生 INP 指标', async ({ page }): Promise<void> => {
  const supported = await page.evaluate(
    (): boolean =>
      'interactionCount' in performance &&
      typeof performance.interactionCount === 'number' &&
      PerformanceObserver.supportedEntryTypes.includes('event'),
  );
  test.skip(!supported, '浏览器缺少原生 interactionCount 或 Event Timing，不能验证真实 INP');
  await page.evaluate((): void => {
    window.sdk.install(new window.sdk.PerformancePlugin());
    const observer = new PerformanceObserver((list: PerformanceObserverEntryList): void => {
      for (const entry of list.getEntries()) {
        if (
          'interactionId' in entry &&
          typeof entry.interactionId === 'number' &&
          entry.interactionId > 0
        ) {
          window.sdk.nativeTimings.push({
            duration: entry.duration,
            interactionId: entry.interactionId,
          });
        }
      }
    });
    const options: PerformanceObserverInit & { durationThreshold: number } = {
      type: 'event',
      buffered: true,
      durationThreshold: 16,
    };
    observer.observe(options);
    const button = document.createElement('button');
    button.textContent = '真实交互';
    button.addEventListener('click', (event: MouseEvent): void => {
      window.sdk.trustedInput = event.isTrusted;
      // 通过 80ms 主线程长任务产生 Event Timing 记录。
      const end = performance.now() + 80;
      while (performance.now() < end) {
        /* 等待长任务结束。 */
      }
      button.textContent = '交互完成';
    });
    document.body.append(button);
  });
  await page.getByRole('button', { name: '真实交互' }).click();
  await expect.poll(() => page.evaluate(() => window.sdk.nativeTimings.length)).toBeGreaterThan(0);
  const result = await page.evaluate(() => {
    window.sdk.cleanup();
    return {
      trusted: window.sdk.trustedInput,
      native: window.sdk.nativeTimings,
      inp: window.sdk.events.filter((event) => event.payload?.['metric'] === 'inp'),
    };
  });
  expect(result.trusted).toBe(true);
  expect(result.native.some((entry) => entry.interactionId > 0 && entry.duration >= 64)).toBe(true);
  expect(result.inp).toHaveLength(1);
  expect(result.inp[0]?.payload?.['value']).toBeGreaterThanOrEqual(64);
  expect(result.inp[0]?.payload?.['interaction_count']).toBeGreaterThan(0);
});
