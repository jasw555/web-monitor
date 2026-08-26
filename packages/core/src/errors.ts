import type { Result, TrackerErrorCode, TrackerErrorShape } from './types';

/** SDK 对外暴露的类型化错误；`cause` 保留底层异常，默认不会进入上报 payload。 */
export class TrackerError extends Error implements TrackerErrorShape {
  readonly code: TrackerErrorCode;
  override readonly cause?: unknown;

  constructor(code: TrackerErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'TrackerError';
    this.code = code;
    this.cause = cause;
  }
}

/** 创建成功分支，和 `err` 配合构造同步 API 的 Result。 */
export function ok<T>(value: T): Result<T, TrackerError> {
  return { ok: true, value };
}

/** 创建失败分支；错误以数据形式返回给调用方。 */
export function err<T = never>(error: TrackerError): Result<T, TrackerError> {
  return { ok: false, error };
}

/** 将未知异常统一转换为 SDK 错误，并保留原始 cause 供调试使用。 */
export function toTrackerError(
  code: TrackerErrorCode,
  message: string,
  cause?: unknown,
): TrackerError {
  if (cause instanceof TrackerError && cause.code === code) {
    return cause;
  }
  return new TrackerError(code, message, cause);
}

/** 判断 AbortError，兼容跨 iframe 或不同运行时产生的同名错误对象。 */
export function isAbortError(value: unknown): boolean {
  if (
    typeof DOMException !== 'undefined' &&
    value instanceof DOMException &&
    value.name === 'AbortError'
  ) {
    return true;
  }
  if (typeof value === 'object' && value !== null && 'name' in value) {
    const name = (value as { readonly name?: unknown }).name;
    return name === 'AbortError';
  }
  return false;
}
