import { expect, test } from '@playwright/test';
import { openFixture } from './support';

test('真实 BFCache 返回恢复 FCP/LCP，并继续采集可信输入的 INP', async ({
  page,
  request,
}, testInfo): Promise<void> => {
  await openFixture(page, request);
  await page.evaluate((): void => {
    window.sdk.install(new window.sdk.PerformancePlugin());
    window.addEventListener('pageshow', (event: PageTransitionEvent): void => {
      sessionStorage.setItem(
        'bfcache-pageshow',
        JSON.stringify({ persisted: event.persisted, trusted: event.isTrusted }),
      );
    });
    const link = document.createElement('a');
    link.href = '/__test__/next';
    link.textContent = '进入下一页再返回';
    document.body.append(link);
    const button = document.createElement('button');
    button.textContent = '恢复后的交互';
    button.addEventListener('click', (event: MouseEvent): void => {
      window.sdk.trustedInput = event.isTrusted;
      const end = performance.now() + 80;
      while (performance.now() < end) {
        /* 通过主线程长任务产生交互延迟。 */
      }
      button.textContent = '恢复后交互完成';
    });
    document.body.append(button);
  });
  await page.getByRole('link', { name: '进入下一页再返回' }).click();
  await page.waitForURL('**/__test__/next');
  await page.goBack({ waitUntil: 'commit' });
  await page.waitForURL('**/tests/browser/', { waitUntil: 'commit' });
  const evidence = await page.evaluate(() => {
    const navigation = performance.getEntriesByType('navigation')[0];
    return {
      pageshow: sessionStorage.getItem('bfcache-pageshow'),
      notRestoredReasons:
        navigation && 'notRestoredReasons' in navigation
          ? JSON.stringify(navigation.notRestoredReasons)
          : 'API unavailable',
    };
  });
  await testInfo.attach('bfcache-evidence.json', {
    body: JSON.stringify(evidence, null, 2),
    contentType: 'application/json',
  });
  // 断言 persisted，排除非 BFCache 页面进入路径。
  expect(evidence.pageshow, `未恢复原因：${evidence.notRestoredReasons}`).toBe(
    JSON.stringify({ persisted: true, trusted: true }),
  );
  await expect
    .poll(() =>
      page.evaluate(() =>
        window.sdk.events
          .filter((event) => event.payload?.['navigation_type'] === 'bfcache_restore')
          .map((event) => event.payload?.['metric']),
      ),
    )
    .toEqual(expect.arrayContaining(['fcp', 'lcp']));
  await page.evaluate((): void => {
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
      durationThreshold: 16,
    };
    observer.observe(options);
  });
  await page.getByRole('button', { name: '恢复后的交互' }).click();
  await expect.poll(() => page.evaluate(() => window.sdk.nativeTimings.length)).toBeGreaterThan(0);
  const result = await page.evaluate(() => {
    window.sdk.cleanup();
    return {
      trusted: window.sdk.trustedInput,
      inp: window.sdk.events.filter(
        (event) =>
          event.payload?.['metric'] === 'inp' &&
          event.payload['navigation_type'] === 'bfcache_restore',
      ),
    };
  });
  expect(result.trusted).toBe(true);
  expect(result.inp).toHaveLength(1);
  expect(result.inp[0]?.payload?.['value']).toBeGreaterThanOrEqual(64);
});
