import { filterUrl } from '@jasw/tracker-sdk-utils';
import type { EnvironmentInfo } from './types';

/**
 * 采集不含敏感内容的浏览器环境信息。
 *
 * 这里采用轻量正则而不是完整 UA 解析库，只输出监控聚合所需的稳定维度；浏览器能力
 * 不足时省略对应字段，不让环境采集阻断 Tracker 初始化。
 * 时间复杂度：O(1)。
 */
export function detectEnv(): EnvironmentInfo {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return {};
  }

  let userAgent = '';
  try {
    userAgent = typeof navigator.userAgent === 'string' ? navigator.userAgent : '';
  } catch {
    // 受限 WebView 可能拒绝读取 userAgent；环境字段留空即可继续初始化。
  }
  const os = detectOs(userAgent);
  const browser = detectBrowser(userAgent);
  let screen: Screen | undefined;
  try {
    screen = window.screen;
  } catch {
    screen = undefined;
  }
  const screenResolution =
    screen && Number.isFinite(screen.width) && Number.isFinite(screen.height)
      ? `${screen.width}x${screen.height}`
      : undefined;
  // client 尺寸代表页面可视区域，不把浏览器窗口外的区域算进 viewport。
  let documentElement: HTMLElement | undefined;
  try {
    documentElement = typeof document === 'undefined' ? undefined : document.documentElement;
  } catch {
    documentElement = undefined;
  }
  const viewport =
    documentElement &&
    Number.isFinite(documentElement.clientWidth) &&
    Number.isFinite(documentElement.clientHeight)
      ? `${documentElement.clientWidth}x${documentElement.clientHeight}`
      : undefined;

  return {
    ...(os ? { os } : {}),
    ...(browser ? { browser } : {}),
    ...(screenResolution ? { screen_resolution: screenResolution } : {}),
    ...(viewport ? { viewport } : {}),
  };
}

/** 读取当前页面地址，并在交给事件组装层前完成 query 脱敏。 */
export function getPageUrl(): string {
  if (typeof location === 'undefined') {
    return '';
  }
  try {
    // 先过滤 query，再把地址交给事件信封，避免凭据进入队列。
    return filterUrl(location.href);
  } catch {
    return '';
  }
}

/** 读取页面标题；SSR 或受限宿主中返回 undefined。 */
export function getPageTitle(): string | undefined {
  if (typeof document === 'undefined') {
    return undefined;
  }
  try {
    return document.title || undefined;
  } catch {
    return undefined;
  }
}

function detectOs(userAgent: string): string | undefined {
  if (/windows phone/i.test(userAgent)) return 'Windows Phone';
  if (/windows/i.test(userAgent)) return 'Windows';
  if (/android/i.test(userAgent)) return 'Android';
  if (/(iphone|ipad|ipod)/i.test(userAgent)) return 'iOS';
  if (/mac os x/i.test(userAgent)) return 'macOS';
  if (/linux/i.test(userAgent)) return 'Linux';
  return undefined;
}

function detectBrowser(userAgent: string): string | undefined {
  if (/edg(e|ios)?\//i.test(userAgent)) return 'Edge';
  if (/(chrome|crios)\//i.test(userAgent) && !/edg(e|ios)?\//i.test(userAgent)) return 'Chrome';
  if (/(firefox|fxios)\//i.test(userAgent)) return 'Firefox';
  if (/safari\//i.test(userAgent) && !/(chrome|crios)\//i.test(userAgent)) return 'Safari';
  if (/trident\//i.test(userAgent) || /msie /i.test(userAgent)) return 'IE';
  return undefined;
}
