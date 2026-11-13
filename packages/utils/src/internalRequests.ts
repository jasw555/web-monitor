/** 不同打包入口仍共享同一 realm 的进行中接收端点，避免 Request 转换丢失内部标记。 */
const REGISTRY = Symbol.for('jasw.tracker.internal-endpoints');
const ABORT_REASONS = Symbol.for('jasw.tracker.internal-abort-reasons');

function getRegistry(create: boolean): Map<string, number> | undefined {
  const existing: unknown = Reflect.get(globalThis, REGISTRY);
  if (existing instanceof Map) return existing;
  if (!create || existing !== undefined) return undefined;
  const registry = new Map<string, number>();
  return Reflect.set(globalThis, REGISTRY, registry) ? registry : undefined;
}

function normalizeUrl(input: string): string {
  const base =
    typeof document !== 'undefined'
      ? document.baseURI
      : typeof location !== 'undefined'
        ? location.href
        : 'http://localhost/';
  const url = new URL(input, base);
  url.hash = '';
  return url.href;
}

/** 登记到请求完成为止；同端点并发使用计数，释放函数可重复调用。 */
export function registerInternalRequest(input: string): () => void {
  try {
    const url = normalizeUrl(input);
    const registry = getRegistry(true);
    if (registry) {
      registry.set(url, (registry.get(url) ?? 0) + 1);
      let active = true;
      return (): void => {
        if (!active) return;
        active = false;
        const count = registry.get(url) ?? 0;
        if (count > 1) registry.set(url, count - 1);
        else registry.delete(url);
      };
    }
  } catch {
    // 宿主禁止全局登记时仍保留 RequestInit 标记，不阻断上报。
  }
  return (): void => undefined;
}

/** 只忽略当前进行中的完整接收 URL，不永久屏蔽同路径的业务请求。 */
export function isInternalRequest(input: string): boolean {
  try {
    return getRegistry(false)?.has(normalizeUrl(input)) ?? false;
  } catch {
    return false;
  }
}

/** 记录 SDK 自身的取消原因；Request 克隆保留 reason 身份，但不会保留 signal 身份。 */
export function markInternalAbort(reason: unknown): void {
  if (typeof reason !== 'object' || reason === null) return;
  try {
    const existing: unknown = Reflect.get(globalThis, ABORT_REASONS);
    if (existing instanceof WeakSet) existing.add(reason);
    else if (existing === undefined) {
      Reflect.set(globalThis, ABORT_REASONS, new WeakSet<object>([reason]));
    }
  } catch {
    // 宿主禁止全局共享时仍释放端点，不长期屏蔽同 URL 的业务请求。
  }
}

/** WeakSet 不延长取消原因的生命周期，也不把相同文本的业务取消当作内部请求。 */
export function isInternalAbort(reason: unknown): boolean {
  if (typeof reason !== 'object' || reason === null) return false;
  try {
    const existing: unknown = Reflect.get(globalThis, ABORT_REASONS);
    return existing instanceof WeakSet && existing.has(reason);
  } catch {
    return false;
  }
}
