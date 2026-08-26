const SENSITIVE_QUERY_KEY = /password|token|secret/i;

/**
 * 对 URL 查询参数中的敏感字段进行脱敏。
 *
 * 错误和行为事件可能携带当前地址，因此这里只替换高风险 query value，保留路径和
 * 普通参数用于问题定位。URL API 失败时保留 hash，并使用字符串级 fallback；时间
 * 复杂度：O(p)，p 为 query 参数数量。
 */
export function filterUrl(input: string): string {
  if (input.length === 0) {
    return input;
  }

  try {
    const parsed = new URL(input);
    for (const [key] of parsed.searchParams) {
      if (SENSITIVE_QUERY_KEY.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return parsed.toString();
  } catch {
    return fallbackFilter(input);
  }
}

function fallbackFilter(input: string): string {
  const separatorIndex = input.indexOf('?');
  if (separatorIndex < 0) {
    return input;
  }

  const prefix = input.slice(0, separatorIndex + 1);
  const queryAndHash = input.slice(separatorIndex + 1);
  const hashIndex = queryAndHash.indexOf('#');
  const query = hashIndex >= 0 ? queryAndHash.slice(0, hashIndex) : queryAndHash;
  const hash = hashIndex >= 0 ? queryAndHash.slice(hashIndex) : '';
  const filtered = query.split('&').map((part) => {
    const equalIndex = part.indexOf('=');
    if (equalIndex < 0) {
      return part;
    }
    const key = part.slice(0, equalIndex);
    return SENSITIVE_QUERY_KEY.test(decodeURIComponentSafe(key)) ? `${key}=%5BREDACTED%5D` : part;
  });
  return `${prefix}${filtered.join('&')}${hash}`;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
