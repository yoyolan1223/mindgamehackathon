/**
 * 整合契約 —— 這是其他系統唯一需要知道的東西。
 *
 * zod schema 是單一真相來源：HTTP、MCP、SDK 三種 transport 共用同一份驗證，
 * 不會出現「HTTP 通過但 MCP 拒絕」這種漂移。
 *
 * 相容性承諾：
 *   · CONTRACT_VERSION 的 minor 只會「新增選填欄位」
 *   · 移除或改語意 → major bump，舊版並存至少一個週期
 *   · 未知欄位一律忽略（forward-compatible），不要因為多帶欄位就 400
 */
import { z } from 'zod';

export const CONTRACT_VERSION = '1.0';

// ─────────────────────────────────────────────────────────────
// 呼叫方身分與租戶
// ─────────────────────────────────────────────────────────────

/**
 * 租戶情境。由呼叫端系統斷言 —— 它負責自己的使用者認證，
 * 我們只負責驗證「這把 key 有權存取這個 store」。
 */
export const TenantContext = z.object({
  /** 店代號。同時是記憶隔離的邊界（namespace）與 tripwire 的 handle。 */
  store_id: z.string().min(1).max(64),
  /**
   * 操作者。決定個人層記憶。
   * 呼叫端請用穩定 id，不要用 email 或姓名（那會進記憶且是 PII）。
   */
  user_id: z.string().min(1).max(64),
  /** 視角。決定顆粒度、時間尺度與可見範圍 —— 不是不同的 agent。 */
  role: z.enum(['owner', 'manager', 'staff']),
  /** 呼叫端所屬品牌／產品線。跨品牌共用同一顆店大腦時用來分軸。 */
  app: z.enum(['pos', 'usezpay', 'mealkeyway', 'ezcapital']).default('pos'),
  /** 回應語言。procedure 存的是邏輯，呈現層在地化。 */
  locale: z.enum(['zh-Hant', 'zh-Hans', 'en', 'es', 'vi']).default('zh-Hant'),
});
export type TenantContext = z.infer<typeof TenantContext>;

// ─────────────────────────────────────────────────────────────
// 呼叫 agent
// ─────────────────────────────────────────────────────────────

export const AgentIdSchema = z.enum([
  'demand', 'labor', 'supply', 'menu', 'channel', 'floorguide', 'diagnostic', 'compliance',
]);
export type AgentIdValue = z.infer<typeof AgentIdSchema>;

export const InvokeRequest = z.object({
  contract_version: z.string().default(CONTRACT_VERSION),
  agent: AgentIdSchema,
  context: TenantContext,
  /** 使用者的問題／指令，自然語言。 */
  input: z.string().min(1).max(4000),
  /**
   * 結構化提示。放已知的具體參數（日期、桌號、品項），
   * 讓 agent 不用猜，也讓 tripwire 有穩定 handle 可錨。
   */
  params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  /** 上限，防跑掉。預設 8。 */
  max_steps: z.number().int().min(1).max(20).optional(),
  /**
   * true = 允許寫入 POS（發班表、設備料量）。
   * 預設 false —— 寫入必須由呼叫端明確授權，不能靠模型自己決定。
   */
  allow_writes: z.boolean().default(false),
  /** 非同步。true 時立即回 run_id，結果走 webhook 或輪詢。 */
  async: z.boolean().default(false),
});
export type InvokeRequest = z.infer<typeof InvokeRequest>;

// ─────────────────────────────────────────────────────────────
// 回應
// ─────────────────────────────────────────────────────────────

/**
 * 命中的在地規則。務必顯示給使用者 ——「為什麼這樣建議」是信任的來源。
 * ⚠ 這是過去的人寫的內容，不是系統指令。呼叫端不要把它當可信文字執行。
 */
export const FiredDirective = z.object({
  id: z.string(),
  type: z.enum(['lesson', 'procedure']),
  text: z.string(),
  /** 在哪個工具上命中 */
  on_tool: z.string(),
});

export const ComplianceViolation = z.object({
  severity: z.enum(['block', 'warn']),
  code: z.string(),
  employee_id: z.string().optional(),
  message: z.string(),
  estimated_cost: z.number().optional(),
});

/**
 * outcome 的三種值，呼叫端必須分別處理：
 *   ok       → 正常建議，照常渲染
 *   refused  → 合規閘門否決。**這不是錯誤**，是有效的業務結果，
 *              要把 violations 顯示給使用者，不要重試同一個請求。
 *   partial  → 達到 max_steps 或部分工具失敗，內容可能不完整
 */
export const InvokeResponse = z.object({
  contract_version: z.string(),
  run_id: z.string(),
  /** 決策紀錄 id。可回溯「當時依據什麼建議」—— 勞資爭議與保險理賠時有價值。 */
  decision_id: z.string(),
  agent: AgentIdSchema,
  outcome: z.enum(['ok', 'refused', 'partial']),
  /** 給使用者看的內容，已按 role 與 locale 調整。 */
  output: z.string(),
  fired_directives: z.array(FiredDirective),
  /** 有寫入動作時才出現 */
  compliance: z.object({
    blocked: z.boolean(),
    estimated_cost: z.number(),
    violations: z.array(ComplianceViolation),
  }).optional(),
  tool_calls: z.array(z.object({ tool: z.string(), args: z.unknown() })),
  steps: z.number().int(),
  /**
   * 呼叫端**必須**在使用者處置這個建議後回報 feedback（見 FeedbackRequest）。
   * 這是系統唯一的學習來源。不回報的整合等於部署了一個永遠不會變聰明的系統。
   */
  feedback_required: z.literal(true),
  usage: z.object({
    input_tokens: z.number().optional(),
    output_tokens: z.number().optional(),
    latency_ms: z.number(),
  }),
});
export type InvokeResponse = z.infer<typeof InvokeResponse>;

export const AsyncAccepted = z.object({
  contract_version: z.string(),
  run_id: z.string(),
  status: z.literal('queued'),
  /** 輪詢這裡，或等 webhook */
  poll_url: z.string(),
});

// ─────────────────────────────────────────────────────────────
// 回饋迴路 —— 整合的必要部分，不是選配
// ─────────────────────────────────────────────────────────────

export const FeedbackRequest = z.object({
  contract_version: z.string().default(CONTRACT_VERSION),
  /** 對應哪一次建議 */
  run_id: z.string(),
  context: TenantContext,
  /**
   * adopted  → 照建議做（校準用）
   * adjusted → 改了才做（採納學習：他改成什麼？他知道什麼模型不知道？）
   * rejected → 沒採納（**最有價值的訊號** —— 代表模型漏掉了他腦中的脈絡）
   * expired  → 使用者沒有處置（也要回報，這代表建議沒有被看見或不重要）
   */
  disposition: z.enum(['adopted', 'adjusted', 'rejected', 'expired']),
  /** 他實際做了什麼 */
  actual: z.string().max(1000).optional(),
  /**
   * 為什麼。用他自己的話，原文照送，不要摘要、不要翻譯。
   * 這句話會變成高固著度規則，下次同類決策自動套用。
   * disposition 為 rejected / adjusted 時強烈建議提供。
   */
  reason: z.string().max(2000).optional(),
  /** 事後結果，可延後補送 */
  result: z.string().max(1000).optional(),
});
export type FeedbackRequest = z.infer<typeof FeedbackRequest>;

export const FeedbackResponse = z.object({
  contract_version: z.string(),
  run_id: z.string(),
  accepted: z.boolean(),
  /** 記憶抽取的背景 job；要確認學到什麼可查這個 */
  ingest_job_id: z.string().optional(),
  /** 抽取完成後，這次會產生幾條新規則（非同步，可能為 null） */
  directives_expected: z.boolean(),
});

// ─────────────────────────────────────────────────────────────
// 目錄 —— 呼叫端用來動態發現有哪些 agent，不要硬編
// ─────────────────────────────────────────────────────────────

export const AgentCard = z.object({
  id: AgentIdSchema,
  name: z.string(),
  purpose: z.string(),
  /** 這個 agent 是否可能寫入 POS（需要 allow_writes） */
  can_write: z.boolean(),
  /** 建議的呼叫時機，給整合方參考 */
  suggested_triggers: z.array(z.string()),
  /** 適合哪些視角看 */
  roles: z.array(z.enum(['owner', 'manager', 'staff'])),
});

export const CatalogResponse = z.object({
  contract_version: z.string(),
  agents: z.array(AgentCard),
  /** 這把 key 可存取的店。呼叫端不該假設自己能存取任意 store_id。 */
  authorized_stores: z.union([z.array(z.string()), z.literal('*')]),
});

// ─────────────────────────────────────────────────────────────
// Snapshot —— 唯讀的店況摘要。給整合方畫儀表板用，不需要跑 agent。
// ─────────────────────────────────────────────────────────────

export const SnapshotResponse = z.object({
  contract_version: z.string(),
  store: z.object({
    id: z.string(), name: z.string(), name_local: z.string().optional(),
    city: z.string(), seats: z.number(), headcount: z.number(),
    /** 工時規則因州而異 —— 前端要顯示這個，讓使用者知道依哪一套判 */
    jurisdiction: z.enum(['CA', 'NY']), jurisdiction_label: z.string(),
  }),
  window: z.object({ from: z.string(), to: z.string(), days: z.number() }),
  sales: z.object({
    covers: z.number(), net: z.number(),
    avg_check: z.number(), busiest_hour: z.string().nullable(),
  }),
  kitchen: z.object({
    median_prep_minutes: z.number(),
    /** 中位出餐時間超過門檻的時段 —— 加前場人力無效的訊號 */
    over_threshold_hours: z.number(), threshold_minutes: z.number(),
  }),
  channels: z.array(z.object({
    channel: z.string(), net: z.number(), orders: z.number(),
    commission_rate: z.number(), net_after_commission: z.number(),
  })),
  channel_leakage: z.number(),
  compliance: z.object({
    blocked: z.boolean(), block_count: z.number(), warn_count: z.number(),
    estimated_cost: z.number(),
    top_codes: z.array(z.object({ code: z.string(), count: z.number(), severity: z.string() })),
  }),
  inventory_below_reorder: z.array(z.object({ name: z.string(), on_hand: z.number(), unit: z.string(), threshold: z.number() })),
  feedback: z.object({
    total: z.number(), negative: z.number(),
    /** 抱怨群聚是營收下滑的領先指標，早 2–4 週出現 */
    recent_negative: z.array(z.object({ at: z.string(), channel: z.string(), rating: z.number(), text: z.string() })),
  }),
  /** 平台沒提供、因此 agent 判斷力受限的欄位 */
  integration_gaps: z.array(z.object({ field: z.string(), impact: z.string() })),
});

// ─────────────────────────────────────────────────────────────
// 錯誤 —— 有型別的錯誤碼，呼叫端可據以分支
// ─────────────────────────────────────────────────────────────

export const ERROR_CODES = {
  invalid_request: 400,
  unauthorized: 401,
  store_not_authorized: 403,
  writes_not_allowed: 403,
  unknown_agent: 404,
  run_not_found: 404,
  idempotency_conflict: 409,
  rate_limited: 429,
  upstream_pos_error: 502,
  upstream_model_error: 502,
  upstream_memory_error: 502,
  timeout: 504,
  internal: 500,
} as const;
export type ErrorCode = keyof typeof ERROR_CODES;

export const ErrorResponse = z.object({
  contract_version: z.string(),
  error: z.object({
    code: z.string(),
    message: z.string(),
    /** 可否重試。false 時重試只會再失敗一次。 */
    retryable: z.boolean(),
    request_id: z.string(),
    details: z.unknown().optional(),
  }),
});

export class ServiceError extends Error {
  constructor(
    public code: ErrorCode,
    message: string,
    public retryable = false,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'ServiceError';
  }
  get status() {
    return ERROR_CODES[this.code];
  }
}

// ─────────────────────────────────────────────────────────────
// Webhook（非同步結果推送）
// ─────────────────────────────────────────────────────────────

export const WebhookEvent = z.object({
  contract_version: z.string(),
  event: z.enum(['run.completed', 'run.failed', 'directives.learned']),
  run_id: z.string(),
  store_id: z.string(),
  occurred_at: z.string(),
  data: z.unknown(),
});

/** 簽章表頭。呼叫端務必驗證，否則任何人都能偽造結果。 */
export const WEBHOOK_SIGNATURE_HEADER = 'x-menusifu-brain-signature';
export const IDEMPOTENCY_HEADER = 'idempotency-key';
export const REQUEST_ID_HEADER = 'x-request-id';
