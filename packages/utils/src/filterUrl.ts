const SENSITIVE_QUERY_KEY = /password|token|secret|authorization|api[_-]?key/i;

/**
 * 对 URL 查询参数中的敏感字段进行脱敏。
 *
 * 错误和行为事件可能携带当前地址，因此会同时过滤普通 query、hash router query
 * 以及 OAuth 常见的 fragment 参数。保留路由路径和普通参数用于定位；URL API 失败
 * 时使用字符串级 fallback。时间复杂度 O(p)，p 为参数数量。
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
    parsed.hash = filterHash(parsed.hash);
    return parsed.toString();
  } catch {
    return fallbackFilter(input);
  }
}

function fallbackFilter(input: string): string {
  const hashIndex = input.indexOf('#');
  const beforeHash = hashIndex >= 0 ? input.slice(0, hashIndex) : input;
  const hash = hashIndex >= 0 ? input.slice(hashIndex) : '';
  const separatorIndex = beforeHash.indexOf('?');
  const filteredBase =
    separatorIndex < 0
      ? beforeHash
      : `${beforeHash.slice(0, separatorIndex + 1)}${filterParameters(
          beforeHash.slice(separatorIndex + 1),
        )}`;
  return `${filteredBase}${filterHash(hash)}`;
}

function filterParameters(value: string): string {
  return value
    .split('&')
    .map((part) => {
      const equalIndex = part.indexOf('=');
      if (equalIndex < 0) {
        return part;
      }
      const key = part.slice(0, equalIndex);
      return SENSITIVE_QUERY_KEY.test(decodeURIComponentSafe(key)) ? `${key}=%5BREDACTED%5D` : part;
    })
    .join('&');
}

/** 过滤 `#/route?token=x` 和 `#access_token=x` 两类 fragment。 */
function filterHash(hash: string): string {
  if (!hash) return hash;
  const separatorIndex = hash.indexOf('?');
  if (separatorIndex >= 0) {
    return `${hash.slice(0, separatorIndex + 1)}${filterParameters(hash.slice(separatorIndex + 1))}`;
  }
  const fragment = hash.slice(1);
  return fragment.includes('=') ? `#${filterParameters(fragment)}` : hash;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
