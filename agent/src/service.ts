/**
 * BrainService —— transport-agnostic 核心。
 *
 * HTTP、MCP、in-process SDK 都呼叫這一個類別，所以三者行為必然一致。
 * 想加 gRPC 或訊息佇列，也只是再包一層 transport，不動這裡。
 *
 * 這一層負責的事：
 *   · 租戶授權（key → 可存取的 store 集合）
 *   · 冪等（同一個 idempotency-key 重送回同一結果，不重跑）
 *   · 寫入授權（allow_writes 未給 → 直接抽掉寫入工具）
 *   · run 紀錄與稽核錨點（decision_id）
 *   · 把 ServiceError 以外的例外收斂成有型別的錯誤
 */
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import {
  CONTRACT_VERSION,
  ServiceError,
  type InvokeRequest,
  type InvokeResponse,
  type FeedbackRequest,
  type TenantContext,
} from './contract.js';
import { AgentRuntime } from './runtime.js';
import { AGENTS, listAgents } from './agents.js';
import { StoreBrain } from './brain.js';
import { buildRunFeedbackTrace } from './trace.js';
import { auditActuals, summarize, inferJurisdiction, RULES } from './compliance.js';
import type { PosAdapter } from './pos.js';
import type { AgentId } from './scope.js';

/** 呼叫端憑證。一把 key 對應一個外部系統，並限定可存取的店。 */
export interface ServiceKey {
  key: string;
  /** 呼叫端名稱，寫進稽核紀錄 */
  caller: string;
  /** '*' = 全平台（僅限內部服務）；否則明確列出 store id */
  stores: string[] | '*';
  /** 這把 key 是否允許寫入 POS。即使請求帶 allow_writes 也要這裡先放行。 */
  canWrite: boolean;
}

export interface RunRecord {
  run_id: string;
  decision_id: string;
  store_id: string;
  user_id: string;
  agent: AgentId;
  caller: string;
  input: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  response?: InvokeResponse;
  error?: { code: string; message: string };
  created_at: string;
  /** 是否已收到 feedback。用來稽核「哪些整合方沒在回報」。 */
  feedback_received: boolean;
}

/** 預設用記憶體實作。正式環境換成 Postgres / Redis 即可（介面刻意極小）。 */
export interface RunStore {
  put(r: RunRecord): Promise<void>;
  get(runId: string): Promise<RunRecord | undefined>;
  /** 冪等索引 */
  byIdempotency(key: string): Promise<RunRecord | undefined>;
  linkIdempotency(key: string, runId: string): Promise<void>;
  markFeedback(runId: string): Promise<void>;
}

/**
 * 檔案持久化。
 *
 * 為什麼需要：run 紀錄若只放記憶體，process 一重啟就找不到 run_id，
 * 回饋會拿到 404 —— 而回饋是系統唯一的學習來源，斷掉是靜默的。
 * 正式環境換 Postgres（介面只有 5 個方法），但預設不該是「重啟即遺失」。
 */
export class FileRunStore implements RunStore {
  private runs = new Map<string, RunRecord>();
  private idem = new Map<string, string>();
  private ready: Promise<void>;

  constructor(private path: string) {
    this.ready = this.load();
  }
  private async load() {
    try {
      const raw = await readFile(this.path, 'utf8');
      const d = JSON.parse(raw) as { runs: RunRecord[]; idem: [string, string][] };
      for (const r of d.runs ?? []) this.runs.set(r.run_id, r);
      for (const [k, v] of d.idem ?? []) this.idem.set(k, v);
    } catch {
      /* 首次啟動沒有檔案，正常 */
    }
  }
  private async flush() {
    await writeFile(
      this.path,
      JSON.stringify({ runs: [...this.runs.values()], idem: [...this.idem.entries()] }, null, 2),
    );
  }
  async put(r: RunRecord) { await this.ready; this.runs.set(r.run_id, r); await this.flush(); }
  async get(id: string) { await this.ready; return this.runs.get(id); }
  async byIdempotency(k: string) {
    await this.ready;
    const id = this.idem.get(k);
    return id ? this.runs.get(id) : undefined;
  }
  async linkIdempotency(k: string, runId: string) { await this.ready; this.idem.set(k, runId); await this.flush(); }
  async markFeedback(id: string) {
    await this.ready;
    const r = this.runs.get(id);
    if (r) { r.feedback_received = true; await this.flush(); }
  }
}

export class MemoryRunStore implements RunStore {
  private runs = new Map<string, RunRecord>();
  private idem = new Map<string, string>();
  async put(r: RunRecord) { this.runs.set(r.run_id, r); }
  async get(id: string) { return this.runs.get(id); }
  async byIdempotency(k: string) {
    const id = this.idem.get(k);
    return id ? this.runs.get(id) : undefined;
  }
  async linkIdempotency(k: string, runId: string) { this.idem.set(k, runId); }
  async markFeedback(id: string) {
    const r = this.runs.get(id);
    if (r) r.feedback_received = true;
  }
}

export interface BrainServiceOptions {
  pos: PosAdapter;
  keys: ServiceKey[];
  runs?: RunStore;
  xtraceApiKey?: string;
  /** 每家店的 group id 對照（同店成員共享記憶用）。可省略。 */
  storeGroups?: Record<string, string>;
  /** 非同步完成時推送 */
  onWebhook?: (event: string, payload: unknown) => Promise<void>;
  /** 預設模型。serverless 有執行時限，故可用環境變數壓低成本與延遲。 */
  defaultModel?: string;
  /** 預設步數上限 */
  defaultMaxSteps?: number;
}

export class BrainService {
  private runtime: AgentRuntime;
  private runs: RunStore;
  private keys: Map<string, ServiceKey>;

  constructor(private opts: BrainServiceOptions) {
    this.runtime = new AgentRuntime(opts.pos, opts.xtraceApiKey);
    this.runs = opts.runs ?? new MemoryRunStore();
    this.keys = new Map(opts.keys.map((k) => [k.key, k]));
  }

  // ── 授權 ──────────────────────────────────────────────────

  authenticate(rawKey: string | undefined): ServiceKey {
    if (!rawKey) throw new ServiceError('unauthorized', '缺少 API key');
    const k = this.keys.get(rawKey.replace(/^Bearer\s+/i, ''));
    if (!k) throw new ServiceError('unauthorized', 'API key 無效');
    return k;
  }

  private authorizeStore(key: ServiceKey, storeId: string) {
    if (key.stores === '*') return;
    if (!key.stores.includes(storeId)) {
      throw new ServiceError(
        'store_not_authorized',
        `這把 key 無權存取 store "${storeId}"`,
      );
    }
  }

  // ── 目錄 ──────────────────────────────────────────────────

  catalog(key: ServiceKey) {
    return {
      contract_version: CONTRACT_VERSION,
      agents: listAgents().map((a) => ({
        id: a.id,
        name: a.name,
        purpose: a.purpose,
        can_write: a.canWrite,
        suggested_triggers: SUGGESTED_TRIGGERS[a.id] ?? [],
        roles: AGENT_ROLES[a.id] ?? ['manager'],
      })),
      authorized_stores: key.stores,
    };
  }

  // ── Snapshot ──────────────────────────────────────────────

  /** 唯讀店況摘要。不跑 LLM，所以便宜、可高頻輪詢。 */
  async snapshot(key: ServiceKey, storeId: string, days = 14) {
    this.authorizeStore(key, storeId);
    const to = new Date().toISOString();
    const from = new Date(Date.now() - days * 864e5).toISOString();
    const pos = this.opts.pos;

    const rest = await pos.getRestaurant(storeId);
    const j = inferJurisdiction(rest.city);
    if (!j) throw new ServiceError('internal', `無法從 "${rest.city}" 推導管轄地`);

    const [buckets, timings, channels, actuals, inv, fb] = await Promise.all([
      pos.getSalesBuckets(storeId, from, to),
      pos.getKitchenTimings(storeId, from, to),
      pos.getChannelMix(storeId, from, to),
      pos.getLaborActuals(storeId, from, to),
      pos.getInventory(storeId),
      pos.getFeedback(storeId, from, to),
    ]);

    const covers = buckets.reduce((s, b) => s + b.covers, 0);
    const net = buckets.reduce((s, b) => s + b.net, 0);
    const busiest = buckets.length
      ? buckets.reduce((a, b) => (b.covers > a.covers ? b : a)).at
      : null;

    const THRESHOLD = 20;
    const preps = timings.map((t) => t.medianPrepMinutes).sort((a, b) => a - b);
    const medPrep = preps.length ? preps[preps.length >> 1]! : 0;

    const audit = summarize(auditActuals(actuals, j), j);
    const codeAgg = new Map<string, { count: number; severity: string }>();
    for (const v of audit.violations) {
      const cur = codeAgg.get(v.code) ?? { count: 0, severity: v.severity };
      cur.count += 1;
      codeAgg.set(v.code, cur);
    }

    const grossCh = channels.reduce((s, c) => s + c.net, 0);
    const netCh = channels.reduce((s, c) => s + c.net * (1 - c.commissionRate), 0);

    const gaps: Array<{ field: string; impact: string }> = [];
    if (actuals.some((a) => a.mealBreakTaken === null)) {
      gaps.push({ field: 'shift.meal_break', impact: 'Cannot evidence that meal breaks were provided — the burden of proof sits with the employer' });
    }
    if (inv.some((i) => i.shelfLifeDays === -1)) {
      gaps.push({ field: 'inventory.shelf_life', impact: 'Cannot separate stockpileable dry goods from perishables — prep and purchasing logic must not treat them alike' });
    }
    gaps.push({
      field: 'order.party_size',
      impact: 'No guest count on orders — "covers" is really check count, so a table of four reads as one. Staffing must convert, not read it literally',
    });
    const resv = await pos.getReservations(storeId, to.slice(0, 10));
    if (!resv.length) {
      gaps.push({ field: 'reservations', impact: 'No 24–72 hour short-horizon demand correction signal — forecasts rely on history alone' });
    }

    return {
      contract_version: CONTRACT_VERSION,
      store: {
        id: storeId, name: rest.name, name_local: rest.nameLocal,
        city: rest.city, seats: rest.seats, headcount: rest.headcount,
        jurisdiction: j, jurisdiction_label: RULES[j].label,
      },
      window: { from, to, days },
      sales: {
        covers, net: Math.round(net * 100) / 100,
        avg_check: covers ? Math.round((net / covers) * 100) / 100 : 0,
        busiest_hour: busiest,
      },
      kitchen: {
        median_prep_minutes: medPrep,
        over_threshold_hours: timings.filter((t) => t.medianPrepMinutes > THRESHOLD).length,
        threshold_minutes: THRESHOLD,
      },
      channels: channels.map((c) => ({
        channel: c.channel, net: Math.round(c.net * 100) / 100, orders: c.orders,
        commission_rate: c.commissionRate,
        net_after_commission: Math.round(c.net * (1 - c.commissionRate) * 100) / 100,
      })),
      channel_leakage: Math.round((grossCh - netCh) * 100) / 100,
      compliance: {
        blocked: audit.blocked, block_count: audit.blockCount,
        warn_count: audit.warnCount, estimated_cost: audit.estimatedCost,
        top_codes: [...codeAgg.entries()]
          .map(([code, v]) => ({ code, count: v.count, severity: v.severity }))
          .sort((a, b) => b.count - a.count).slice(0, 6),
      },
      inventory_below_reorder: inv
        .filter((i: any) => i.reorderThreshold != null && i.onHand < i.reorderThreshold)
        .map((i: any) => ({ name: i.name, on_hand: i.onHand, unit: i.unit, threshold: i.reorderThreshold })),
      feedback: {
        total: fb.length,
        negative: fb.filter((f) => f.rating <= 2).length,
        recent_negative: fb.filter((f) => f.rating <= 2).slice(-6).reverse()
          .map((f) => ({ at: f.at, channel: f.channel, rating: f.rating, text: f.text })),
      },
      integration_gaps: gaps,
    };
  }

  // ── 呼叫 ──────────────────────────────────────────────────

  async invoke(
    key: ServiceKey,
    req: InvokeRequest,
    meta: { idempotencyKey?: string; requestId: string },
  ): Promise<InvokeResponse> {
    this.authorizeStore(key, req.context.store_id);

    const def = AGENTS[req.agent as AgentId];
    if (!def) throw new ServiceError('unknown_agent', `未知的 agent "${req.agent}"`);

    // 冪等：同一個 key 重送回同一結果，不重跑（避免重複發班表）
    if (meta.idempotencyKey) {
      const prior = await this.runs.byIdempotency(meta.idempotencyKey);
      if (prior) {
        if (prior.status === 'succeeded' && prior.response) return prior.response;
        if (prior.status === 'running' || prior.status === 'queued') {
          throw new ServiceError('idempotency_conflict', '同一個 idempotency-key 的請求仍在執行中', true);
        }
      }
    }

    // 寫入授權：兩道都要過 —— key 允許，且請求明確要求
    const wantsWrite = req.allow_writes && def.canWrite;
    if (req.allow_writes && !key.canWrite) {
      throw new ServiceError('writes_not_allowed', '這把 key 沒有寫入 POS 的權限');
    }

    const run_id = `run_${randomUUID()}`;
    const decision_id = `dec_${req.context.store_id}_${req.agent}_${Date.now().toString(36)}`;
    const rec: RunRecord = {
      run_id, decision_id,
      store_id: req.context.store_id,
      user_id: req.context.user_id,
      agent: req.agent as AgentId,
      caller: key.caller,
      input: req.input,
      status: 'running',
      created_at: new Date().toISOString(),
      feedback_received: false,
    };
    await this.runs.put(rec);
    if (meta.idempotencyKey) await this.runs.linkIdempotency(meta.idempotencyKey, run_id);

    const t0 = Date.now();
    try {
      const result = await this.runtime.run({
        storeId: req.context.store_id,
        agentId: req.agent,
        userId: req.context.user_id,
        role: req.context.role,
        prompt: this.composePrompt(req),
        appId: req.context.app,
        storeGroupId: this.opts.storeGroups?.[req.context.store_id],
        maxSteps: req.max_steps ?? this.opts.defaultMaxSteps,
        model: this.opts.defaultModel,
        // 未授權寫入時直接把寫入工具抽掉 —— 不是靠 prompt 勸阻
        withoutWrites: !wantsWrite,
        locale: req.context.locale,
      });

      // 合規否決是有效業務結果，不是錯誤
      const refusal = result.toolCalls.find((c) => /publish_|set_prep/.test(c.tool));
      const compliance = result.compliance;
      const outcome: InvokeResponse['outcome'] =
        compliance?.blocked ? 'refused'
        : result.steps >= (req.max_steps ?? 8) ? 'partial'
        : 'ok';

      const response: InvokeResponse = {
        contract_version: CONTRACT_VERSION,
        run_id, decision_id,
        agent: req.agent,
        outcome,
        output: result.text,
        fired_directives: result.directivesFired.map((d, i) => ({
          id: d.id ?? `dir_${i}`,
          type: (d.type === 'procedure' ? 'procedure' : 'lesson') as 'lesson' | 'procedure',
          text: d.text ?? '',
          on_tool: d.tool,
        })),
        ...(compliance ? { compliance } : {}),
        tool_calls: result.toolCalls,
        steps: result.steps,
        feedback_required: true,
        usage: {
          input_tokens: (result.usage as any)?.inputTokens,
          output_tokens: (result.usage as any)?.outputTokens,
          latency_ms: Date.now() - t0,
        },
      };

      rec.status = 'succeeded';
      rec.response = response;
      await this.runs.put(rec);
      void refusal; // 保留給後續稽核用
      return response;
    } catch (e) {
      rec.status = 'failed';
      rec.error = { code: 'internal', message: (e as Error).message };
      await this.runs.put(rec);
      if (e instanceof ServiceError) throw e;
      throw this.classify(e as Error);
    }
  }

  /** 非同步：立即回 run_id，背景跑完推 webhook。 */
  async invokeAsync(key: ServiceKey, req: InvokeRequest, meta: { requestId: string }) {
    this.authorizeStore(key, req.context.store_id);
    const run_id = `run_${randomUUID()}`;
    await this.runs.put({
      run_id,
      decision_id: `dec_${req.context.store_id}_${req.agent}_${Date.now().toString(36)}`,
      store_id: req.context.store_id, user_id: req.context.user_id,
      agent: req.agent as AgentId, caller: key.caller, input: req.input,
      status: 'queued', created_at: new Date().toISOString(), feedback_received: false,
    });

    // 故意不 await：立刻回應呼叫端
    void (async () => {
      try {
        const r = await this.invoke(key, { ...req, async: false }, { requestId: meta.requestId });
        const rec = await this.runs.get(run_id);
        if (rec) { rec.status = 'succeeded'; rec.response = r; await this.runs.put(rec); }
        await this.opts.onWebhook?.('run.completed', { run_id, store_id: req.context.store_id, data: r });
      } catch (e) {
        const rec = await this.runs.get(run_id);
        if (rec) { rec.status = 'failed'; rec.error = { code: 'internal', message: (e as Error).message }; await this.runs.put(rec); }
        await this.opts.onWebhook?.('run.failed', { run_id, store_id: req.context.store_id, error: (e as Error).message });
      }
    })();

    return { contract_version: CONTRACT_VERSION, run_id, status: 'queued' as const, poll_url: `/v1/runs/${run_id}` };
  }

  async getRun(key: ServiceKey, runId: string) {
    const r = await this.runs.get(runId);
    if (!r) throw new ServiceError('run_not_found', `找不到 run "${runId}"`);
    this.authorizeStore(key, r.store_id);
    return r;
  }

  // ── 回饋迴路 ──────────────────────────────────────────────

  async feedback(key: ServiceKey, req: FeedbackRequest) {
    this.authorizeStore(key, req.context.store_id);
    const run = await this.runs.get(req.run_id);
    if (!run) throw new ServiceError('run_not_found', `找不到 run "${req.run_id}"`);

    const brain = new StoreBrain({
      storeId: req.context.store_id,
      storeGroupId: this.opts.storeGroups?.[req.context.store_id],
      apiKey: this.opts.xtraceApiKey,
    });

    // ⚠ 必須用符號錨定的軌跡寫入，不能用自然語言敘述 ——
    // 實測：散文只產出 fact，trigger 撈不到；帶工具名與 handle 才會產出
    // procedure / lesson。錨點取自這次 run 真正呼叫過的工具與 args。
    const messages = buildRunFeedbackTrace({
      agentId: run.agent,
      storeId: req.context.store_id,
      question: run.input,
      toolCalls: run.response?.tool_calls ?? [],
      recommended: run.response?.output?.slice(0, 700) ?? '(not captured)',
      disposition: req.disposition,
      actual: req.actual,
      reason: req.reason,
      result: req.result,
    });

    const job = await brain.learn(messages, {
      userId: req.context.user_id,
      convId: `fb-${req.run_id}`,
      agentId: run.agent,
    });

    await this.runs.markFeedback(req.run_id);
    return {
      contract_version: CONTRACT_VERSION,
      run_id: req.run_id,
      accepted: true,
      ingest_job_id: job.id,
      directives_expected: req.disposition !== 'adopted' && Boolean(req.reason),
    };
  }

  /** 稽核：哪些整合方沒在回報 feedback。沒有回報的整合等於不會學習。 */
  async feedbackHealth(_key: ServiceKey) {
    return { note: '正式環境請在 RunStore 實作聚合查詢（依 caller 統計 feedback_received 比例）' };
  }

  // ── 內部 ──────────────────────────────────────────────────

  private composePrompt(req: InvokeRequest) {
    if (!req.params || !Object.keys(req.params).length) return req.input;
    const p = Object.entries(req.params).map(([k, v]) => `${k}=${v}`).join(', ');
    // params 明確帶入，讓 tripwire 有穩定 handle 可錨
    return `${req.input}\n\n已知參數：${p}`;
  }

  private classify(e: Error): ServiceError {
    const m = e.message.toLowerCase();
    if (m.includes('pos ')) return new ServiceError('upstream_pos_error', e.message, true);
    if (m.includes('timeout') || m.includes('etimedout')) return new ServiceError('timeout', e.message, true);
    if (m.includes('rate') && m.includes('limit')) return new ServiceError('rate_limited', e.message, true);
    if (m.includes('anthropic') || m.includes('model')) return new ServiceError('upstream_model_error', e.message, true);
    if (m.includes('xtrace') || m.includes('memory')) return new ServiceError('upstream_memory_error', e.message, true);
    return new ServiceError('internal', e.message, false);
  }
}

// ── 給整合方的參考資訊 ──────────────────────────────────────

const SUGGESTED_TRIGGERS: Partial<Record<AgentId, string[]>> = {
  demand: ['每日 06:00 批次', '班表編輯畫面開啟時'],
  labor: ['排班畫面開啟時', '每週三產生下週班表', '當日 15:00 檢查晚班'],
  supply: ['每日打烊前產生隔日備料表', '進貨單建立時'],
  menu: ['每月 1 日', '食材成本更新後', '老闆開啟報表頁'],
  channel: ['每月 1 日', '外送佔比週變動超過 5 個百分點'],
  floorguide: ['POS 開桌時', '出單前', '新員工上班第一週每張單'],
  diagnostic: ['毛利週變動超過 2 個百分點', '評分下降', '老闆主動詢問'],
  compliance: ['每日打卡資料同步後', '班表發布前（強制）'],
};

const AGENT_ROLES: Partial<Record<AgentId, Array<'owner' | 'manager' | 'staff'>>> = {
  demand: ['owner', 'manager'],
  labor: ['owner', 'manager'],
  supply: ['manager'],
  menu: ['owner', 'manager'],
  channel: ['owner'],
  floorguide: ['staff'],
  diagnostic: ['owner', 'manager'],
  compliance: ['owner', 'manager'],
};
