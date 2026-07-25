/**
 * OpenAPI 描述 —— 讓整合方能自動生成 client，不必看我們的原始碼。
 * 由 contract.ts 的 zod schema 轉出，所以永遠與實際驗證一致。
 */
import { z } from 'zod';
import {
  CONTRACT_VERSION, InvokeRequest, InvokeResponse, FeedbackRequest,
  FeedbackResponse, CatalogResponse, ErrorResponse, AsyncAccepted,
} from './contract.js';

const j = (s: z.ZodType) => z.toJSONSchema(s, { target: 'draft-7', io: 'input' });
const jOut = (s: z.ZodType) => z.toJSONSchema(s, { target: 'draft-7', io: 'output' });

export function openApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'MenuSifu Decision Brain API',
      version: CONTRACT_VERSION,
      description:
        '亞洲餐廳決策 agent。嵌入任何系統使用。\n\n' +
        '**整合必要條件**：每次 /v1/invoke 之後，使用者處置了建議就必須呼叫 /v1/feedback。' +
        '那是系統唯一的學習來源；不回報 feedback 的整合等於部署了一個永遠不會變聰明的系統。\n\n' +
        '**outcome=refused 不是錯誤**，是合規閘門的有效否決，HTTP 仍為 200，' +
        '請把 compliance.violations 顯示給使用者，並且不要重試同一個請求。',
    },
    servers: [{ url: '/', description: 'same-origin' }],
    security: [{ bearerAuth: [] }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer', description: '服務 key，一個外部系統一把，並限定可存取的 store' },
      },
      schemas: {
        InvokeRequest: j(InvokeRequest),
        InvokeResponse: jOut(InvokeResponse),
        AsyncAccepted: jOut(AsyncAccepted),
        FeedbackRequest: j(FeedbackRequest),
        FeedbackResponse: jOut(FeedbackResponse),
        CatalogResponse: jOut(CatalogResponse),
        ErrorResponse: jOut(ErrorResponse),
      },
      parameters: {
        IdempotencyKey: {
          name: 'Idempotency-Key', in: 'header', required: false,
          schema: { type: 'string' },
          description: '寫入類請求務必帶。重送同一個 key 回傳同一結果，不會重跑（避免重複發班表）。',
        },
        RequestId: {
          name: 'X-Request-Id', in: 'header', required: false,
          schema: { type: 'string' }, description: '會回寫到回應表頭與錯誤內容，方便對日誌。',
        },
      },
    },
    paths: {
      '/v1/health': {
        get: { summary: '存活探測', security: [], responses: { 200: { description: 'ok' } } },
      },
      '/v1/catalog': {
        get: {
          summary: '列出 agent 與本 key 可存取的店',
          description: '呼叫端請動態讀取，不要硬編 agent 清單。',
          responses: {
            200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/CatalogResponse' } } } },
            401: { description: 'key 無效', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
          },
        },
      },
      '/v1/invoke': {
        post: {
          summary: '呼叫 agent',
          parameters: [{ $ref: '#/components/parameters/IdempotencyKey' }, { $ref: '#/components/parameters/RequestId' }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/InvokeRequest' } } } },
          responses: {
            200: {
              description: '完成。outcome 為 ok / refused / partial —— refused 也是 200。',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/InvokeResponse' } } },
            },
            202: {
              description: 'async=true 時受理，走 poll_url 或 webhook',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/AsyncAccepted' } } },
            },
            403: { description: '無權存取該 store，或 key 不允許寫入', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
            409: { description: '同一 idempotency-key 仍在執行中', content: { 'application/json': { schema: { $ref: '#/components/schemas/ErrorResponse' } } } },
          },
        },
      },
      '/v1/runs/{run_id}': {
        get: {
          summary: '查詢一次執行（含非同步結果）',
          parameters: [{ name: 'run_id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { 200: { description: 'ok' }, 404: { description: '找不到' } },
        },
      },
      '/v1/feedback': {
        post: {
          summary: '回報使用者對建議的處置（整合必要）',
          description:
            'disposition=rejected 且附上 reason 時價值最高 —— 那句話會變成高固著度規則，' +
            '下次同類決策自動套用。reason 請原文照送，不要摘要或翻譯。',
          parameters: [{ $ref: '#/components/parameters/IdempotencyKey' }],
          requestBody: { required: true, content: { 'application/json': { schema: { $ref: '#/components/schemas/FeedbackRequest' } } } },
          responses: {
            200: { description: 'ok', content: { 'application/json': { schema: { $ref: '#/components/schemas/FeedbackResponse' } } } },
            404: { description: 'run_id 不存在' },
          },
        },
      },
    },
  };
}
