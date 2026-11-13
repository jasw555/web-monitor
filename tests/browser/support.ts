import type { APIRequestContext, Page } from '@playwright/test';
import type {} from './fixture';

export interface CapturedRequest {
  readonly body: string;
  readonly contentType: string;
}

function isCapturedRequest(value: unknown): value is CapturedRequest {
  return (
    typeof value === 'object' &&
    value !== null &&
    'body' in value &&
    typeof value.body === 'string' &&
    'contentType' in value &&
    typeof value.contentType === 'string'
  );
}

export async function receivedRequests(request: APIRequestContext): Promise<CapturedRequest[]> {
  const response = await request.get('/__test__/received');
  const value: unknown = await response.json();
  if (!Array.isArray(value) || !value.every(isCapturedRequest))
    throw new Error('本地接收器响应格式错误');
  return value;
}

export async function openFixture(page: Page, request: APIRequestContext): Promise<void> {
  await request.post('/__test__/reset');
  await page.goto('/tests/browser/');
  await page.waitForFunction((): boolean => typeof window.sdk !== 'undefined');
}
