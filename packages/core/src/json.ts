import { err, ok, toTrackerError, type TrackerError } from './errors';
import type { JsonObject, JsonValue, ReportEvent, Result } from './types';

export const MAX_JSON_DEPTH = 20;
export const MAX_EVENT_BYTES = 48 * 1024;
export const MAX_BATCH_BYTES = 60 * 1024;

const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const REPORT_FIELDS = new Set([
  'event_id',
  'app_id',
  'event_type',
  'timestamp',
  'device_id',
  'session_id',
  'page_url',
  'page_title',
  'os',
  'browser',
  'screen_resolution',
  'viewport',
  'sdk_version',
  'tags',
  'extra',
  'payload',
]);

/**
 * 校验并深复制 JSON 对象，使入队数据与调用方后续修改完全隔离。
 *
 * 只接受 JSON 原子值、数组和普通对象；拒绝循环引用、危险原型键、非有限数字、
 * undefined、函数及特殊对象。时间复杂度 O(n)，额外空间 O(n)，n 为节点数。
 */
export function snapshotJsonObject(value: unknown): Result<JsonObject, TrackerError> {
  try {
    if (!isPlainRecord(value)) {
      return err(toTrackerError('INVALID_EVENT', '事件扩展字段必须是普通对象'));
    }
    return ok(cloneJson(value, 0, new Set()) as JsonObject);
  } catch (cause: unknown) {
    return err(toTrackerError('INVALID_EVENT', errorMessage(cause), cause));
  }
}

/**
 * 完整校验事件信封并返回只含协议字段的深快照。
 * 时间复杂度 O(n)，其中 n 为事件内所有 JSON 节点数量。
 */
export function snapshotReportEvent(value: unknown): Result<ReportEvent, TrackerError> {
  try {
    if (!isPlainRecord(value)) {
      return err(toTrackerError('INVALID_EVENT', '事件信封必须是普通对象'));
    }
    for (const key of Object.keys(value)) {
      if (!REPORT_FIELDS.has(key)) throw new TypeError(`事件信封包含未知字段 ${key}`);
    }
    assertRequiredString(value, 'event_id');
    assertRequiredString(value, 'app_id');
    assertRequiredString(value, 'event_type');
    assertRequiredString(value, 'device_id');
    assertRequiredString(value, 'session_id');
    assertString(value, 'page_url');
    assertRequiredString(value, 'sdk_version');
    assertFiniteNumber(value, 'timestamp');
    assertOptionalString(value, 'page_title');
    assertOptionalString(value, 'os');
    assertOptionalString(value, 'browser');
    assertOptionalString(value, 'screen_resolution');
    assertOptionalString(value, 'viewport');
    assertPlainObject(value, 'tags');
    assertPlainObject(value, 'extra');
    assertPlainObject(value, 'payload');

    const snapshot = cloneJson(value, 0, new Set()) as unknown as ReportEvent;
    const bytes = jsonByteLength(snapshot);
    if (bytes > MAX_EVENT_BYTES) {
      throw new TypeError(`单条事件超过 ${MAX_EVENT_BYTES} 字节限制`);
    }
    return ok(snapshot);
  } catch (cause: unknown) {
    return err(toTrackerError('INVALID_EVENT', errorMessage(cause), cause));
  }
}

/** 计算 JSON UTF-8 字节数；无法序列化时返回正无穷，复杂度 O(n)。 */
export function jsonByteLength(value: unknown): number {
  try {
    const serialized = JSON.stringify(value);
    return typeof serialized === 'string' ? stringByteLength(serialized) : Number.POSITIVE_INFINITY;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

function cloneJson(value: unknown, depth: number, ancestors: Set<object>): JsonValue {
  if (depth > MAX_JSON_DEPTH) throw new TypeError(`事件嵌套深度不能超过 ${MAX_JSON_DEPTH} 层`);
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('事件不能包含 NaN 或 Infinity');
    return value;
  }
  if (typeof value !== 'object') throw new TypeError(`事件包含不可序列化的 ${typeof value}`);
  if (!Array.isArray(value) && !isPlainRecord(value)) {
    throw new TypeError('事件只能包含数组和普通对象');
  }
  if (ancestors.has(value)) throw new TypeError('事件不能包含循环引用');

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => cloneJson(item, depth + 1, ancestors));
    }
    const result: JsonObject = {};
    for (const key of Object.keys(value)) {
      if (BLOCKED_KEYS.has(key)) throw new TypeError(`事件包含不安全字段 ${key}`);
      result[key] = cloneJson(value[key], depth + 1, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertRequiredString(value: Record<string, unknown>, key: string): void {
  if (typeof value[key] !== 'string' || value[key].trim().length === 0) {
    throw new TypeError(`${key} 必须是非空字符串`);
  }
}

function assertString(value: Record<string, unknown>, key: string): void {
  if (typeof value[key] !== 'string') throw new TypeError(`${key} 必须是字符串`);
}

function assertOptionalString(value: Record<string, unknown>, key: string): void {
  if (value[key] !== undefined && typeof value[key] !== 'string') {
    throw new TypeError(`${key} 必须是字符串`);
  }
}

function assertFiniteNumber(value: Record<string, unknown>, key: string): void {
  if (typeof value[key] !== 'number' || !Number.isFinite(value[key])) {
    throw new TypeError(`${key} 必须是有限数字`);
  }
}

function assertPlainObject(value: Record<string, unknown>, key: string): void {
  if (!isPlainRecord(value[key])) throw new TypeError(`${key} 必须是普通对象`);
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : '事件不是有效 JSON 数据';
}

/** 不依赖 TextEncoder 的 UTF-8 字节计数，兼容 Safari 14；时间复杂度 O(n)。 */
export function stringByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}
