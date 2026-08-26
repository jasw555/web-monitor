/** SDK 配置和扩展字段使用的普通键值对象。 */
export type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 复制可递归遍历的数组和普通对象；其他值按引用/值原样返回。
 * 这是合并函数保持输入不可变的关键，时间复杂度与被复制的属性数成正比。
 */
function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => cloneValue(item));
  }
  if (!isRecord(value)) {
    return value;
  }

  const result: JsonRecord = {};
  for (const [key, nested] of Object.entries(value)) {
    result[key] = cloneValue(nested);
  }
  return result;
}

/**
 * 深度合并普通对象，数组和原始值采用后者覆盖前者。
 *
 * 配置与扩展字段保持不可变，SDK 不会修改调用方对象。数组不会按下标拼接，Date、
 * Map 等非普通对象也按后者整体替换，让协议结果更容易预测。时间复杂度：O(n)，n
 * 为所有输入对象和嵌套数组中的属性数量；额外空间 O(n)。
 */
export function deepMerge<T extends JsonRecord>(base: T, ...sources: readonly JsonRecord[]): T {
  const result = cloneValue(base) as JsonRecord;

  for (const source of sources) {
    mergeInto(result, source);
  }

  return result as T;
}

function mergeInto(target: JsonRecord, source: JsonRecord): void {
  for (const [key, value] of Object.entries(source)) {
    const current = target[key];
    if (isRecord(current) && isRecord(value)) {
      mergeInto(current, value);
      continue;
    }
    target[key] = cloneValue(value);
  }
}
