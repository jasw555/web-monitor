import type { StorageLike } from './types';

class MemoryStorage implements StorageLike {
  private readonly values = new Map<string, string>();

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }
}

const memoryLocalStorage = new MemoryStorage();
const memorySessionStorage = new MemoryStorage();

/** 获取可用的浏览器存储；探针失败时退回进程内的内存实现。 */
export function getStorage(kind: 'local' | 'session'): StorageLike {
  const fallback = kind === 'local' ? memoryLocalStorage : memorySessionStorage;
  try {
    const candidate = kind === 'local' ? globalThis.localStorage : globalThis.sessionStorage;
    if (!candidate) {
      return fallback;
    }
    // 使用近乎不可能与业务键冲突的临时键；即使发生碰撞，也会恢复原值。
    const probeKey = `__jasw_tracker_probe_${Date.now()}_${Math.random().toString(36).slice(2)}__`;
    const previous = candidate.getItem(probeKey);
    candidate.setItem(probeKey, '1');
    if (previous === null) candidate.removeItem(probeKey);
    else candidate.setItem(probeKey, previous);
    return candidate;
  } catch {
    return fallback;
  }
}

/** 读取存储值；读取异常按未命中处理。 */
export function safeRead(storage: StorageLike, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

/** 写入存储值；返回值表示宿主是否接受了本次写入。 */
export function safeWrite(storage: StorageLike, key: string, value: string): boolean {
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** 删除存储值；删除失败不会向业务页面抛出异常。 */
export function safeRemove(storage: StorageLike, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // 存储不可用时保持静默，内存队列仍然可以工作。
  }
}
