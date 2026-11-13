import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import type { ViteDevServer } from 'vite';
import type { CapturedRequest } from './support';

const received: CapturedRequest[] = [];
let holdFirstResponse = false;
let heldResponse: ServerResponse | undefined;
const metadata: unknown = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);
const version =
  typeof metadata === 'object' &&
  metadata !== null &&
  'version' in metadata &&
  typeof metadata.version === 'string'
    ? metadata.version
    : 'test';

function reply(response: ServerResponse, body: string, type = 'text/plain', status = 200): void {
  response.writeHead(status, { 'content-type': type });
  response.end(body);
}

/** 本地测试 HTTP 路由。 */
function handle(request: IncomingMessage, response: ServerResponse, next: () => void): void {
  const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
  if (path === '/__test__/reset') {
    if (heldResponse && !heldResponse.destroyed) reply(heldResponse, '', 'text/plain', 204);
    heldResponse = undefined;
    holdFirstResponse = false;
    received.length = 0;
    reply(response, '{}', 'application/json');
  } else if (path === '/__test__/hold-first') {
    holdFirstResponse = true;
    reply(response, '{}', 'application/json');
  } else if (path === '/__test__/held-state') {
    reply(
      response,
      JSON.stringify({
        held: heldResponse !== undefined,
        acknowledged: heldResponse?.writableEnded ?? false,
      }),
      'application/json',
    );
  } else if (path === '/__test__/received') {
    reply(response, JSON.stringify(received), 'application/json');
  } else if (path === '/__test__/collect') {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string): void => {
      body += chunk;
    });
    request.on('end', (): void => {
      received.push({ body, contentType: request.headers['content-type'] ?? '' });
      if (holdFirstResponse) {
        holdFirstResponse = false;
        heldResponse = response;
        return;
      }
      // 超过 8 次请求后返回 503，防止递归上报耗尽测试资源。
      reply(response, '', 'text/plain', received.length > 8 ? 503 : 204);
    });
  } else if (path === '/__test__/throw.js') {
    reply(response, 'throw new Error("browser-script-error");', 'application/javascript');
  } else if (path === '/__test__/next') {
    reply(
      response,
      '<!doctype html><html lang="zh-CN"><title>导航完成</title><body>已进入下一页面</body></html>',
      'text/html',
    );
  } else if (path.startsWith('/__test__/api/')) {
    if (path.endsWith('/slow')) {
      const timer = setTimeout((): void => reply(response, 'slow'), 300);
      response.once('close', (): void => clearTimeout(timer));
    } else reply(response, 'ok', 'text/plain', path.endsWith('/second') ? 202 : 200);
  } else next();
}

export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  define: { __JASW_SDK_VERSION__: JSON.stringify(version) },
  server: { host: '127.0.0.1', port: 4179, strictPort: true, hmr: false },
  plugins: [
    {
      name: 'local-sdk-browser-fixture',
      configureServer(server: ViteDevServer): void {
        server.middlewares.use(handle);
      },
    },
  ],
});
