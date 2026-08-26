import { describe, expect, it } from 'vitest';
import { Tracker } from '../../core/src';
import { ErrorPlugin } from '../../plugin-error/src';
import { PerformancePlugin } from '../../plugin-performance/src';

describe('plugin structural compatibility', () => {
  it('内置插件可注册到 core Tracker', () => {
    const tracker = new Tracker();
    expect(tracker.use(new ErrorPlugin()).ok).toBe(true);
    expect(tracker.use(new PerformancePlugin()).ok).toBe(true);
  });
});
