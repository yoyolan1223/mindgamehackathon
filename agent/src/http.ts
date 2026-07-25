/**
 * HTTP transport。任何語言的系統都能接。
 *
 *   GET  /v1/catalog                 有哪些 agent、這把 key 能存取哪些店
 *   POST /v1/invoke                  呼叫 agent（同步或非同步）
 *   GET  /v1/runs/:run_id            查非同步結果
 *   POST /v1/feedback                回報處置 ← 整合的必要部分
 *   GET  /v1/health                  存活探測
 *   GET  /v1/openapi.json            機器可讀的介面描述
 *
 * 表頭：
 *   Authorization: Bearer <service key>   必填
 *   Idempotency-Key: <uuid>               寫入類請求強烈建議
 *   X-Request-Id: <uuid>                  選填，會回寫到錯誤與日誌
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  CONTRACT_VERSION, InvokeRequest, FeedbackRequest, ServiceError,
  IDEMPOTENCY_HEADER, REQUEST_ID_HEADER,
} from './contract.js';
import type { BrainService } from './service.js';
import { openApiSpec } from './openapi.js';
import { handleMcp } from './mcp.js';

const MAX_BODY = 1_000_000;

/**
 * 找 console.html。
 * bundler 打包後相對於 import.meta.url 的路徑會變，所以逐一試候選位置，
 * 並在真的找不到時回一個看得懂的訊息，而不是 500。
 */
let consoleHtml: string | undefined;
async function loadConsole(): Promise<string> {
  if (consoleHtml) return consoleHtml;
  const here = new URL('.', import.meta.url).pathname;
  const candidates = [
    new URL('../public/console.html', import.meta.url).pathname,
    join(here, 'public/console.html'),
    join(here, '../public/console.html'),
    join(process.cwd(), 'public/console.html'),
    join(process.cwd(), 'agent/public/console.html'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) {
      consoleHtml = await readFile(c, 'utf8');
      return consoleHtml;
    }
  }
  return `<!doctype html><meta charset="utf-8"><title>Decision Brain</title>
<body style="font:15px system-ui;max-width:36rem;margin:15vh auto;padding:0 1.5rem">
<h1 style="font-size:19px">Console asset not bundled</h1>
<p>The API is running — <code>/v1/catalog</code>, <code>/v1/invoke</code> and
<code>/mcp</code> all work. Only this static page is missing from the deployment
bundle.</p>
<p>Fix: keep <code>public/**</code> in <code>vercel.json</code> →
<code>functions["api/index.ts"].includeFiles</code>.</p>
<p>Searched:<br><code style="font-size:12px">${candidates.join('<br>')}</code></p>
</body>`;
}

const readJson = (req: IncomingMessage) =>
  new Promise<unknown>((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new ServiceError('invalid_request', 'Request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new ServiceError('invalid_request', 'Request body is not valid JSON')); }
    });
    req.on('error', reject);
  });

/**
 * 可重用的 request handler。
 * 本機用 createHttpApi 包成 server；Vercel 上由 api/index.ts 直接當 function 用。
 * 兩邊共用同一份路由，所以行為不會分歧。
 */
export function createRequestHandler(service: BrainService, bootstrap?: { consoleToken?: string }) {
  const send = (res: ServerResponse, code: number, body: unknown, reqId: string) => {
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      [REQUEST_ID_HEADER]: reqId,
      'cache-control': 'no-store',
    });
    res.end(JSON.stringify(body));
  };

  const fail = (res: ServerResponse, e: unknown, reqId: string) => {
    const err = e instanceof ServiceError ? e : new ServiceError('internal', (e as Error).message);
    if (err.code === 'internal') console.error(`[${reqId}]`, e);
    send(res, err.status, {
      contract_version: CONTRACT_VERSION,
      error: {
        code: err.code, message: err.message,
        retryable: err.retryable, request_id: reqId,
        ...(err.details ? { details: err.details } : {}),
      },
    }, reqId);
  };

  return async (req: IncomingMessage, res: ServerResponse) => {
    const reqId = (req.headers[REQUEST_ID_HEADER] as string) || randomUUID();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';

    try {
      // Operator console（靜態頁；它自己會向使用者要 service key）
      if ((path === '/' || path === '/console') && req.method === 'GET') {
        // 注入 console 專用 token，使用者不必手動輸入。
        // 注入的是臨時 token，不是真實整合方的 key。
        const html = (await loadConsole()).replace(
          '/*__BRAIN_BOOTSTRAP__*/',
          `window.__BRAIN__=${JSON.stringify({ token: bootstrap?.consoleToken ?? null })};`,
        );
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return void res.end(html);
      }

      if (path === '/v1/health') {
        return send(res, 200, { status: 'ok', contract_version: CONTRACT_VERSION }, reqId);
      }
      if (path === '/v1/openapi.json') {
        return send(res, 200, openApiSpec(), reqId);
      }

      // MCP transport：同一個 service，行為與 HTTP 一致
      if (path === '/mcp' && req.method === 'POST') {
        return void (await handleMcp(service, req, res, await readJson(req)));
      }
      if (path === '/mcp') {
        // MCP host 有時會先 GET 探測 SSE；我們只支援 POST
        res.writeHead(405, { allow: 'POST' }).end();
        return;
      }

      // 以下全部需要授權
      const key = service.authenticate(req.headers.authorization);

      if (path === '/v1/catalog' && req.method === 'GET') {
        return send(res, 200, service.catalog(key), reqId);
      }

      if (path === '/v1/priorities/catalog' && req.method === 'GET') {
        return send(res, 200, service.prioritiesCatalog(), reqId);
      }

      const prioMatch = path.match(/^\/v1\/stores\/([\w-]+)\/priorities$/);
      if (prioMatch) {
        if (req.method === 'GET') {
          return send(res, 200, await service.getPriorities(key, prioMatch[1]!), reqId);
        }
        if (req.method === 'PUT' || req.method === 'POST') {
          const body = (await readJson(req)) as Record<string, unknown>;
          const userId = String(body.user_id ?? 'operator');
          return send(res, 200, await service.setPriorities(key, prioMatch[1]!, body, userId), reqId);
        }
      }

      const snapMatch = path.match(/^\/v1\/stores\/([\w-]+)\/snapshot$/);
      if (snapMatch && req.method === 'GET') {
        const days = Number(url.searchParams.get('days') ?? 14);
        return send(res, 200, await service.snapshot(key, snapMatch[1]!, days), reqId);
      }

      if (path === '/v1/invoke' && req.method === 'POST') {
        const parsed = InvokeRequest.safeParse(await readJson(req));
        if (!parsed.success) {
          throw new ServiceError('invalid_request', 'Request does not match the schema', false, parsed.error.issues);
        }
        const body = parsed.data;
        if (body.async) {
          return send(res, 202, await service.invokeAsync(key, body, { requestId: reqId }), reqId);
        }
        const out = await service.invoke(key, body, {
          idempotencyKey: req.headers[IDEMPOTENCY_HEADER] as string | undefined,
          requestId: reqId,
        });
        // refused 是有效業務結果 → 200，不是 4xx。呼叫端要渲染 violations。
        return send(res, 200, out, reqId);
      }

      const runMatch = path.match(/^\/v1\/runs\/([\w-]+)$/);
      if (runMatch && req.method === 'GET') {
        const r = await service.getRun(key, runMatch[1]!);
        return send(res, 200, {
          contract_version: CONTRACT_VERSION,
          run_id: r.run_id, decision_id: r.decision_id, status: r.status,
          agent: r.agent, created_at: r.created_at,
          feedback_received: r.feedback_received,
          ...(r.response ? { response: r.response } : {}),
          ...(r.error ? { error: r.error } : {}),
        }, reqId);
      }

      if (path === '/v1/feedback' && req.method === 'POST') {
        const parsed = FeedbackRequest.safeParse(await readJson(req));
        if (!parsed.success) {
          throw new ServiceError('invalid_request', 'Request does not match the schema', false, parsed.error.issues);
        }
        return send(res, 200, await service.feedback(key, parsed.data), reqId);
      }

      throw new ServiceError('unknown_agent', `No route for ${req.method} ${path}`);
    } catch (e) {
      fail(res, e, reqId);
    }
  };
}

/** 本機開發用：把 handler 包成一個真的 HTTP server。 */
export function createHttpApi(service: BrainService, bootstrap?: { consoleToken?: string }) {
  return createServer(createRequestHandler(service, bootstrap));
}
