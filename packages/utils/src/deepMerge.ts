/** SDK 配置和扩展字段使用的普通键值对象。 */
export type JsonRecord = Record<string, unknown>;

const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** 仅把对象字面量和无原型字典视为可递归合并的记录。 */
function isPlainRecord(value: unknown): value is JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * 复制数组和普通对象；Date、Map、Set 等有自身语义的对象按整体值覆盖。
 *
 * `ancestors` 只跟踪当前递归路径，因此同一对象被多处引用是合法的，而真正的循环
 * 引用会抛出明确的 TypeError，不会演变成栈溢出。时间复杂度 O(n)，额外空间 O(d)，
 * n 为可遍历属性数，d 为最大嵌套深度。
 */
function cloneValue(value: unknown, ancestors: Set<object>): unknown {
  if (!Array.isArray(value) && !isPlainRecord(value)) return value;
  if (ancestors.has(value)) throw new TypeError('deepMerge 不支持循环引用');

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => cloneValue(item, ancestors));
    }

    const result: JsonRecord = {};
    for (const key of Object.keys(value)) {
      if (BLOCKED_KEYS.has(key)) continue;
      result[key] = cloneValue(value[key], ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * 深度合并普通对象，数组、原始值和特殊对象采用后者覆盖前者。
 *
 * 函数忽略 `__proto__`、`constructor`、`prototype` 三个危险键，避免不可信配置污染
 * 对象原型。输入保持不可变；Date、Map、Set 等特殊对象不会被错误展开为空对象。
 * 时间复杂度 O(n)，额外空间 O(n)，n 为所有普通对象和数组中的可遍历属性数。
 *
 * @throws {TypeError} 输入包含循环引用时抛出，调用方可在边界转换为业务错误。
 */
export function deepMerge<T extends JsonRecord>(base: T, ...sources: readonly JsonRecord[]): T {
  const result = cloneValue(base, new Set()) as JsonRecord;
  for (const source of sources) mergeInto(result, source, new Set());
  return result as T;
}

function mergeInto(target: JsonRecord, source: JsonRecord, ancestors: Set<object>): void {
  if (ancestors.has(source)) throw new TypeError('deepMerge 不支持循环引用');
  ancestors.add(source);
  try {
    for (const key of Object.keys(source)) {
      if (BLOCKED_KEYS.has(key)) continue;
      const value = source[key];
      const current = target[key];
      if (isPlainRecord(current) && isPlainRecord(value)) {
        mergeInto(current, value, ancestors);
      } else {
        target[key] = cloneValue(value, ancestors);
      }
    }
  } finally {
    ancestors.delete(source);
  }
}
