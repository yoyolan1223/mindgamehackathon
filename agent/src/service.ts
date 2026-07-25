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
import {
  catalogForClient, validatePriorities, prioritiesAsText, hasPriorities,
  type StorePriorities,
} from './priorities.js';
import { type SettingsStore, MemorySettingsStore } from './settings.js';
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
  /** 店設定（priorities）。省略則用記憶體實作。 */
  settings?: SettingsStore;
}

export class BrainService {
  private runtime: AgentRuntime;
  private runs: RunStore;
  private settings: SettingsStore;
  private keys: Map<string, ServiceKey>;

  constructor(private opts: BrainServiceOptions) {
    this.runtime = new AgentRuntime(opts.pos, opts.xtraceApiKey);
    this.runs = opts.runs ?? new MemoryRunStore();
    this.settings = opts.settings ?? new MemorySettingsStore();
    this.keys = new Map(opts.keys.map((k) => [k.key, k]));
  }

  // ── Onboarding priorities ─────────────────────────────────

  /** 可選項目與分組。前端據此渲染，不要硬編。 */
  prioritiesCatalog() {
    return { contract_version: CONTRACT_VERSION, ...catalogForClient() };
  }

  async getPriorities(key: ServiceKey, storeId: string) {
    this.authorizeStore(key, storeId);
    const p = await this.settings.getPriorities(storeId);
    return {
      contract_version: CONTRACT_VERSION,
      store_id: storeId,
      configured: hasPriorities(p),
      priorities: p,
    };
  }

  /**
   * 存優先順序。兩處都寫：
   *   · SettingsStore —— UI 要精確讀回（記憶層是語意檢索，不適合當設定的真相）
   *   · XTrace        —— 這才是它長期該待的地方，讓 agent 自然召回，
   *                      且是這家店的第一批高固著度事實（解冷啟動）
   * XTrace 寫入失敗不阻擋設定生效 —— 設定本身比記憶沉澱更即時重要。
   */
  async setPriorities(key: ServiceKey, storeId: string, body: unknown, userId: string) {
    this.authorizeStore(key, storeId);
    const v = validatePriorities(body);
    if (!v.ok) throw new ServiceError('invalid_request', v.error);

    const p: StorePriorities = {
      ...v.value,
      updated_at: new Date().toISOString(),
      updated_by: userId,
    };
    await this.settings.setPriorities(storeId, p);

    let ingest_job_id: string | undefined;
    try {
      const brain = new StoreBrain({
        storeId,
        storeGroupId: this.opts.storeGroups?.[storeId],
        apiKey: this.opts.xtraceApiKey,
      });
      const text = prioritiesAsText(p);
      const job = await brain.learn(
        [
          {
            role: 'user',
            content:
              `Operator-stated priorities for store \`${storeId}\`. These are axioms and outrank ` +
              `model defaults for every decision at this store.\n${text}`,
          },
          {
            role: 'assistant',
            content:
              `Recorded as high-entrenchment facts for \`${storeId}\`. Every recommendation must state ` +
              `which priority it followed when two of them conflict.`,
          },
        ],
        { userId, convId: `priorities-${storeId}-${p.updated_at}`, agentId: 'diagnostic' },
      );
      ingest_job_id = job.id;
    } catch (e) {
      console.warn('[service] priorities 寫入記憶層失敗（設定仍已生效）:', (e as Error).message);
    }

    return { contract_version: CONTRACT_VERSION, store_id: storeId, priorities: p, ingest_job_id };
  }

  // ── 授權 ──────────────────────────────────────────────────

  authenticate(rawKey: string | undefined): ServiceKey {
    if (!rawKey) throw new ServiceError('unauthorized', 'Missing API key');
    const k = this.keys.get(rawKey.replace(/^Bearer\s+/i, ''));
    if (!k) throw new ServiceError('unauthorized', 'Invalid API key');
    return k;
  }

  private authorizeStore(key: ServiceKey, storeId: string) {
    if (key.stores === '*') return;
    if (!key.stores.includes(storeId)) {
      throw new ServiceError(
        'store_not_authorized',
        `This key is not authorised for store "${storeId}"`,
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
    if (!j) throw new ServiceError('internal', `Could not infer a jurisdiction from "${rest.city}"`);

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
    if (!def) throw new ServiceError('unknown_agent', `Unknown agent "${req.agent}"`);

    // 冪等：同一個 key 重送回同一結果，不重跑（避免重複發班表）
    if (meta.idempotencyKey) {
      const prior = await this.runs.byIdempotency(meta.idempotencyKey);
      if (prior) {
        if (prior.status === 'succeeded' && prior.response) return prior.response;
        if (prior.status === 'running' || prior.status === 'queued') {
          throw new ServiceError('idempotency_conflict', 'A request with this idempotency key is still running', true);
        }
      }
    }

    // 寫入授權：兩道都要過 —— key 允許，且請求明確要求
    const wantsWrite = req.allow_writes && def.canWrite;
    if (req.allow_writes && !key.canWrite) {
      throw new ServiceError('writes_not_allowed', 'This key is not permitted to write back to the POS');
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

    const priorities = await this.settings.getPriorities(req.context.store_id);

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
        priorities,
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
    if (!r) throw new ServiceError('run_not_found', `Run "${runId}" not found`);
    this.authorizeStore(key, r.store_id);
    return r;
  }

  // ── 回饋迴路 ──────────────────────────────────────────────

  async feedback(key: ServiceKey, req: FeedbackRequest) {
    this.authorizeStore(key, req.context.store_id);
    const run = await this.runs.get(req.run_id);
    if (!run) throw new ServiceError('run_not_found', `Run "${req.run_id}" not found`);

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
    return { note: 'Implement an aggregate query in RunStore for production (feedback_received rate by caller)' };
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
  demand: ['Daily 06:00 batch', 'When the scheduling screen opens'],
  labor: ['When the scheduling screen opens', 'Wednesdays, to draft next week', '15:00 same-day check on the dinner shift'],
  supply: ['Before close, to set tomorrow\'s prep', 'When a purchase order is created'],
  menu: ['1st of the month', 'After food costs change', 'When the owner opens reports'],
  channel: ['1st of the month', 'When delivery share moves more than 5 points week over week'],
  floorguide: ['When a table opens in the POS', 'Before firing a course', 'Every ticket during a new hire\'s first week'],
  diagnostic: ['When gross margin moves more than 2 points week over week', 'When ratings drop', 'When the owner asks'],
  compliance: ['After each daily punch sync', 'Before a schedule is published (mandatory)'],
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
