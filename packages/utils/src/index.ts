/** 无副作用工具入口；这些函数可以独立复用，也不会注册浏览器监听器。 */
export { deepMerge, type JsonRecord } from './deepMerge';
export { filterUrl, redactUrlText } from './filterUrl';
export { observeHistory, type HistoryNavigationType } from './observeHistory';
export { generateId, generateUUID } from './id';
export {
  isInternalAbort,
  isInternalRequest,
  markInternalAbort,
  registerInternalRequest,
} from './internalRequests';
export { getStorage, safeRead, safeRemove, safeWrite } from './storage';
export type { StorageLike } from './storage';
export { throttle, type ThrottledFunction } from './throttle';
