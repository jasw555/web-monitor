import { describe, expect, it, vi } from 'vitest';

import {
  deepMerge,
  filterUrl,
  generateId,
  generateUUID,
  getStorage,
  safeRead,
  safeRemove,
  safeWrite,
  throttle,
} from '../../utils/src/index';

describe('utils', () => {
  it('deepMerge 保持输入不可变并递归合并对象', () => {
    const base = { nested: { a: 1 }, list: [1] };
    const merged = deepMerge(base, { nested: { b: 2 }, list: [2] });
    expect(merged).toEqual({ nested: { a: 1, b: 2 }, list: [2] });
    expect(base).toEqual({ nested: { a: 1 }, list: [1] });
    (merged.list as number[]).push(3);
    expect(base.list).toEqual([1]);
  });

  it('filterUrl 脱敏敏感参数并保留普通参数', () => {
    const value = filterUrl('https://example.test/path?token=abc&env=prod#section');
    expect(value).toContain('token=%5BREDACTED%5D');
    expect(value).toContain('env=prod');
  });

  it('filterUrl fallback 保留无值参数、hash，并处理非法编码键', () => {
    const value = filterUrl('/path?flag&%E0%A4%A=secret&token=abc#section');
    expect(value).toContain('flag');
    expect(value).toContain('%E0%A4%A=secret');
    expect(value).toContain('token=%5BREDACTED%5D');
    expect(value).toContain('#section');
  });

  it('生成指定长度 ID 与 UUID', () => {
    expect(generateId(12)).toHaveLength(12);
    expect(generateId(Number.NaN)).toHaveLength(12);
    expect(generateUUID()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  it('crypto 仅提供 getRandomValues 时仍生成 UUID', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: <T extends ArrayBufferView>(array: T): T => array,
    });
    expect(generateUUID()).toMatch(/^[0-9a-f-]{36}$/);
    vi.unstubAllGlobals();
  });

  it('crypto 仅提供 randomUUID 时优先使用原生 UUID', () => {
    vi.stubGlobal('crypto', {
      randomUUID: () => '00000000-0000-4000-8000-000000000000',
    });
    expect(generateUUID()).toBe('00000000-0000-4000-8000-000000000000');
    vi.unstubAllGlobals();
  });

  it('crypto API 抛错时退回伪随机实现', () => {
    vi.stubGlobal('crypto', {
      getRandomValues: (): never => {
        throw new Error('blocked');
      },
      randomUUID: (): never => {
        throw new Error('blocked');
      },
    });
    expect(generateId(4)).toHaveLength(4);
    expect(generateUUID()).toMatch(/^[0-9a-f-]{36}$/);
    vi.unstubAllGlobals();
  });

  it('throttle 支持 trailing 调用和 cancel', () => {
    vi.useFakeTimers();
    const callback = vi.fn<(value: number) => void>();
    const throttled = throttle(callback, 100);
    throttled(1);
    throttled(2);
    expect(callback).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    expect(callback).toHaveBeenLastCalledWith(2);
    throttled(3);
    throttled.cancel();
    vi.advanceTimersByTime(100);
    expect(callback).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('throttle 在 timer 已取消但回调仍触发时安全忽略空参数', () => {
    vi.useFakeTimers();
    const callback = vi.fn();
    const throttled = throttle(callback, 100);
    const clearTimeoutMock = vi.fn();
    vi.stubGlobal('clearTimeout', clearTimeoutMock);
    throttled(1);
    throttled(2);
    throttled.cancel();
    vi.advanceTimersByTime(100);
    expect(callback).toHaveBeenCalledOnce();
    expect(clearTimeoutMock).toHaveBeenCalled();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('安全存储工具封装读写、删除和异常 fallback', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    };
    expect(safeWrite(storage, 'key', 'value')).toBe(true);
    expect(safeRead(storage, 'key')).toBe('value');
    safeRemove(storage, 'key');
    expect(safeRead(storage, 'key')).toBeNull();

    const broken = {
      getItem: () => {
        throw new Error('read');
      },
      setItem: () => {
        throw new Error('write');
      },
      removeItem: () => {
        throw new Error('remove');
      },
    };
    expect(safeRead(broken, 'key')).toBeNull();
    expect(safeWrite(broken, 'key', 'value')).toBe(false);
    expect(() => safeRemove(broken, 'key')).not.toThrow();
    expect(getStorage('local')).toBeDefined();
    expect(getStorage('session')).toBeDefined();

    vi.stubGlobal('localStorage', undefined);
    vi.stubGlobal('sessionStorage', undefined);
    const localFallback = getStorage('local');
    const sessionFallback = getStorage('session');
    expect(safeWrite(localFallback, 'fallback', 'local')).toBe(true);
    expect(safeRead(localFallback, 'fallback')).toBe('local');
    expect(safeWrite(sessionFallback, 'fallback', 'session')).toBe(true);
    expect(safeRead(sessionFallback, 'fallback')).toBe('session');
    safeRemove(localFallback, 'fallback');
    safeRemove(sessionFallback, 'fallback');

    vi.stubGlobal('localStorage', broken);
    expect(getStorage('local')).toBeDefined();
    vi.unstubAllGlobals();
  });
});
