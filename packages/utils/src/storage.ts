/**
 * 浏览器存储的最小接口，便于在 SSR、隐私模式和单元测试中注入安全实现。
 */
export interface StorageLike {
  readonly length?: number;
  getItem(key: string): string | null;
  key?(index: number): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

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

/**
 * 获取可用的浏览器存储，不可用时退回进程内存实现。
 * 时间复杂度：O(1)；探针只写入并删除一个临时键。
 */
export function getStorage(kind: 'local' | 'session'): StorageLike {
  const fallback = kind === 'local' ? memoryLocalStorage : memorySessionStorage;
  try {
    const candidate = kind === 'local' ? globalThis.localStorage : globalThis.sessionStorage;
    if (!candidate) return fallback;
    // 随机化探针并恢复潜在旧值，避免删除宿主恰好使用的同名数据。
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

/** 安全读取存储值；存储异常按未命中处理，避免影响事件采集。 */
export function safeRead(storage: StorageLike, key: string): string | null {
  try {
    return storage.getItem(key);
  } catch {
    return null;
  }
}

/** 安全写入存储值；返回值表示宿主是否接受了本次写入。 */
export function safeWrite(storage: StorageLike, key: string, value: string): boolean {
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/** 安全删除存储值；删除失败时保持静默，内存队列仍可继续工作。 */
export function safeRemove(storage: StorageLike, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // 私密模式或宿主限制下，删除失败不影响内存队列。
  }
}
