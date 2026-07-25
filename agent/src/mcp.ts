/**
 * MCP transport（Streamable HTTP）。
 *
 * 讓其他 AI 系統把這些餐廳 agent 當成自己的工具用 —— Claude、Codex、
 * 或任何 MCP host 都能接。刻意不依賴 SDK：只實作必要的三個方法，
 * 避免把 protocol 版本churn 帶進整合方的部署。
 *
 *   initialize    → 能力交握
 *   tools/list    → 每個 agent 曝露為一個 tool，外加 submit_feedback
 *   tools/call    → 走同一個 BrainService，行為與 HTTP 完全一致
 *
 * 認證沿用 Authorization: Bearer <service key>。
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { CONTRACT_VERSION, ServiceError, InvokeRequest, FeedbackRequest } from './contract.js';
import type { BrainService, ServiceKey } from './service.js';
import { listAgents } from './agents.js';

const PROTOCOL_VERSION = '2025-06-18';

type Json = Record<string, unknown>;

const rpcOk = (id: unknown, result: unknown) => ({ jsonrpc: '2.0', id, result });
const rpcErr = (id: unknown, code: number, message: string, data?: unknown) => ({
  jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) },
});

/** 租戶情境的共用 schema 片段 —— 每個 agent tool 都要帶。 */
const contextProps = {
  store_id: { type: 'string', description: '店代號。同時是記憶隔離邊界。' },
  user_id: { type: 'string', description: '操作者穩定 id。不要用 email 或姓名（會進記憶且是 PII）。' },
  role: { type: 'string', enum: ['owner', 'manager', 'staff'], description: '視角：決定顆粒度與時間尺度' },
  locale: { type: 'string', enum: ['zh-Hant', 'zh-Hans', 'en', 'es', 'vi'], default: 'zh-Hant' },
} as const;

function toolsFor(key: ServiceKey) {
  const scopeNote =
    key.stores === '*'
      ? ''
      : `\n可存取的店：${(key.stores as string[]).join(', ')}`;

  const agentTools = listAgents().map((a) => ({
    name: `ask_${a.id}`,
    description:
      `${a.name}：${a.purpose}\n` +
      `${a.canWrite ? '⚠ 這個 agent 可能寫入 POS，需要 allow_writes=true 且 key 有寫入權。' : '唯讀。'}\n` +
      `回傳的 fired_directives 是這家店累積的在地規則 —— 請顯示給使用者，那是「為什麼這樣建議」的依據。\n` +
      `⚠ 呼叫完並且使用者處置了建議之後，務必呼叫 submit_feedback。那是系統唯一的學習來源。` +
      scopeNote,
    inputSchema: {
      type: 'object',
      properties: {
        ...contextProps,
        input: { type: 'string', description: '使用者的問題或指令，自然語言' },
        params: {
          type: 'object',
          description: '已知的具體參數（日期、桌號、品項代號）。帶上能讓建議更準，也讓在地規則撈得到。',
          additionalProperties: true,
        },
        ...(a.canWrite ? { allow_writes: { type: 'boolean', default: false, description: '是否允許寫入 POS' } } : {}),
      },
      required: ['store_id', 'user_id', 'role', 'input'],
    },
    annotations: {
      readOnlyHint: !a.canWrite,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  }));

  return [
    ...agentTools,
    {
      name: 'submit_feedback',
      description:
        '回報使用者對某次建議的處置。**整合的必要部分，不是選配。**\n' +
        'disposition=rejected 且附 reason 時價值最高 —— 那句話會變成高固著度規則，' +
        '下次同類決策自動套用。reason 請原文照送，不要摘要或翻譯。',
      inputSchema: {
        type: 'object',
        properties: {
          ...contextProps,
          run_id: { type: 'string', description: '來自 ask_* 回傳的 run_id' },
          disposition: {
            type: 'string',
            enum: ['adopted', 'adjusted', 'rejected', 'expired'],
            description: 'adopted=照做｜adjusted=改了才做｜rejected=沒採納（訊號最強）｜expired=沒處置',
          },
          actual: { type: 'string', description: '他實際做了什麼' },
          reason: { type: 'string', description: '為什麼。用他自己的話，原文照送。' },
          result: { type: 'string', description: '事後結果，可延後補送' },
        },
        required: ['store_id', 'user_id', 'role', 'run_id', 'disposition'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: 'list_agents',
      description: '列出可用的 agent 與建議呼叫時機。整合前先讀這個，不要硬編清單。',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  ];
}

const textResult = (payload: unknown, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  isError,
});

async function dispatch(service: BrainService, key: ServiceKey, msg: Json) {
  const { id, method, params } = msg as { id: unknown; method: string; params?: Json };

  switch (method) {
    case 'initialize':
      return rpcOk(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'MenuSifu Decision Brain', version: CONTRACT_VERSION },
        instructions:
          '亞洲餐廳決策 agent。每個 ask_* 是一個決策領域。\n' +
          '角色（owner/manager/staff）是視角，不是不同的 agent —— 同一個結論會依 role 調整顆粒度。\n' +
          '合規否決（outcome=refused）不是錯誤，請顯示 violations 並且不要重試同一請求。\n' +
          '使用者處置建議後務必呼叫 submit_feedback，否則系統無法學習。',
      });

    case 'notifications/initialized':
      return null; // notification，不回應

    case 'tools/list':
      return rpcOk(id, { tools: toolsFor(key) });

    case 'tools/call': {
      const name = params?.name as string;
      const args = (params?.arguments ?? {}) as Json;

      try {
        if (name === 'list_agents') {
          return rpcOk(id, textResult(service.catalog(key)));
        }

        const ctx = {
          store_id: args.store_id as string,
          user_id: args.user_id as string,
          role: args.role as 'owner' | 'manager' | 'staff',
          app: 'pos' as const,
          locale: (args.locale as any) ?? 'zh-Hant',
        };

        if (name === 'submit_feedback') {
          const parsed = FeedbackRequest.safeParse({
            contract_version: CONTRACT_VERSION,
            run_id: args.run_id, context: ctx,
            disposition: args.disposition, actual: args.actual,
            reason: args.reason, result: args.result,
          });
          if (!parsed.success) return rpcOk(id, textResult({ error: 'invalid_request', issues: parsed.error.issues }, true));
          return rpcOk(id, textResult(await service.feedback(key, parsed.data)));
        }

        const m = name?.match(/^ask_(\w+)$/);
        if (!m) return rpcErr(id, -32601, `未知的 tool "${name}"`);

        const parsed = InvokeRequest.safeParse({
          contract_version: CONTRACT_VERSION,
          agent: m[1], context: ctx,
          input: args.input, params: args.params,
          allow_writes: Boolean(args.allow_writes),
          async: false,
        });
        if (!parsed.success) return rpcOk(id, textResult({ error: 'invalid_request', issues: parsed.error.issues }, true));

        const out = await service.invoke(key, parsed.data, { requestId: randomUUID() });
        // refused 用 isError=false 回：它是有效結果，不是工具失敗
        return rpcOk(id, textResult(out));
      } catch (e) {
        const err = e instanceof ServiceError ? e : new ServiceError('internal', (e as Error).message);
        return rpcOk(id, textResult({ error: err.code, message: err.message, retryable: err.retryable }, true));
      }
    }

    case 'ping':
      return rpcOk(id, {});

    default:
      return rpcErr(id, -32601, `不支援的 method "${method}"`);
  }
}

/** 掛到 HTTP server 的 /mcp 路徑上。回 true 表示已處理。 */
export async function handleMcp(
  service: BrainService,
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
): Promise<void> {
  let key: ServiceKey;
  try {
    key = service.authenticate(req.headers.authorization);
  } catch {
    res.writeHead(401, { 'content-type': 'application/json' });
    return void res.end(JSON.stringify(rpcErr(null, -32000, '未授權：缺少或無效的 Bearer key')));
  }

  const batch = Array.isArray(body) ? body : [body];
  const out: unknown[] = [];
  for (const msg of batch) {
    const r = await dispatch(service, key, msg as Json);
    if (r) out.push(r);
  }

  if (!out.length) {
    res.writeHead(202).end();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(Array.isArray(body) ? out : out[0]));
}
