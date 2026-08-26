const ID_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * 生成短随机标识，用于 device/session 兼容场景。
 *
 * `length` 会被规范化为至少 1 个字符；异常或非有限值回到默认长度 12。这里不引入
 * nanoid 等运行时依赖，优先使用 Web Crypto。时间复杂度：O(length)。
 */
export function generateId(length = 12): string {
  const safeLength = Number.isFinite(length) ? Math.max(1, Math.floor(length)) : 12;
  const cryptoObject = getCrypto();
  const values = new Uint32Array(safeLength);
  let hasCryptoValues = false;
  if (cryptoObject && typeof cryptoObject.getRandomValues === 'function') {
    try {
      cryptoObject.getRandomValues(values);
      hasCryptoValues = true;
    } catch {
      // 某些 WebView 或隐私模式会暴露 API，但实际调用仍可能失败。
    }
  }

  let result = '';
  for (let index = 0; index < safeLength; index += 1) {
    const randomValue = hasCryptoValues ? values[index]! : Math.floor(Math.random() * 0xffffffff);
    result += ID_ALPHABET[randomValue % ID_ALPHABET.length];
  }
  return result;
}

/**
 * 生成 RFC 4122 风格 UUID。
 *
 * 事件 ID 需要比 session/device ID 更长；优先使用原生 randomUUID，并为旧浏览器提供
 * 不依赖库的降级路径。时间复杂度：O(1)。
 */
export function generateUUID(): string {
  const cryptoObject = getCrypto();
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
    try {
      return cryptoObject.randomUUID();
    } catch {
      // randomUUID 不可用时继续尝试 getRandomValues。
    }
  }

  const bytes = new Uint8Array(16);
  let hasCryptoValues = false;
  if (cryptoObject && typeof cryptoObject.getRandomValues === 'function') {
    try {
      cryptoObject.getRandomValues(bytes);
      hasCryptoValues = true;
    } catch {
      // 没有可用的 Web Crypto 时使用 Math.random 填充字节。
    }
  }
  if (!hasCryptoValues) {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

interface CryptoLike {
  getRandomValues?<T extends ArrayBufferView>(array: T): T;
  randomUUID?: () => `${string}-${string}-${string}-${string}-${string}`;
}

function getCrypto(): CryptoLike | undefined {
  const candidate = globalThis.crypto;
  if (
    !candidate ||
    (typeof candidate.getRandomValues !== 'function' && typeof candidate.randomUUID !== 'function')
  ) {
    return undefined;
  }
  return candidate as CryptoLike;
}
