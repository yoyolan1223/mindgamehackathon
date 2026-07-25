import { MemoryClient } from '@xtraceai/memory';
import type { Message } from '@xtraceai/memory';
import {
  AGENT,
  APP,
  ROLE,
  storeNamespace,
  storeGroupName,
  sanitizeForPlatform,
  type AgentId,
  type AppId,
  type Role,
} from './scope.js';

export interface StoreBrainOptions {
  storeId: string;
  /** 店的 group id（grp_…）。用 ensureStoreGroup() 建立後存回你自己的 DB。 */
  storeGroupId?: string;
  apiKey?: string;
}

/**
 * 一顆店大腦。
 *
 * 兩條路徑，成本差異是整個規模化的關鍵：
 *
 *   hot()  → POST /v1/memories/trigger   不計入月配額，可以在每次決策前自由呼叫
 *   cold() → POST /v1/memories/recall    計費，只在需要跨池推理時才用
 *
 * 15,000 家店 × 每天約 20 個決策 ≈ 30 萬次/天。
 * 如果每次都走 LLM 推理，經濟上不可行；hot() 不計費才讓 85/15 的分層成立。
 */
export class StoreBrain {
  private client: MemoryClient;
  private storeId: string;
  private ns: string;
  private storeGroupId?: string;

  constructor(opts: StoreBrainOptions) {
    const apiKey = opts.apiKey ?? process.env.XTRACE_API_KEY;
    if (!apiKey) throw new Error('缺少 XTRACE_API_KEY（app.xtrace.ai → Settings → API Keys，格式 xtk_…）');
    this.client = new MemoryClient({ apiKey });
    this.storeId = opts.storeId;
    this.ns = storeNamespace(opts.storeId);
    this.storeGroupId = opts.storeGroupId;
  }

  /** 抽取 job 的輪詢器（ingest 是非同步的，wait:true 只持住 30 秒就會退回 pending）。 */
  get jobs() {
    return this.client.memories.jobs;
  }

  /** 建店 group。id 是存取邊界，務必存回自己的 DB 並做 ACL —— XTrace 不追蹤成員。 */
  async ensureStoreGroup(displayName: string) {
    const group = await this.client.groups.create({
      name: storeGroupName(this.storeId),
      prompt:
        `這家餐廳（${displayName}）的營運事實與方法：來客規律、廚房產能、` +
        `排班慣例、備料標準、菜單表現、供應商往來、法規適用。` +
        `不包含任何員工的個人私事、健康、家庭、財務或憑證。`,
    });
    this.storeGroupId = group.id;
    return group;
  }

  // ───────────────────────── 熱路徑（85%，不計費） ─────────────────────────

  /**
   * 決策前的 procedural recall。
   * 在 Decision Path 的第 ② 步呼叫：撈出過去在這個動作上學到的 lesson / procedure。
   *
   * 回傳是「建議性的，不是命令」（XTrace 的原文），所以 Compliance 的 axiom 檢查
   * 仍必須在第 ⑤ 步獨立執行，不能靠這裡的結果代替。
   */
  async hot(
    action: { tool: string; args?: Record<string, unknown>; output?: string },
    ctx: { userId: string; agentId: AgentId; task?: string; appId?: AppId },
  ) {
    const base = {
      // args 裡的具體 handle（store id、決策代號）才是 tripwire 的 firing signal，
      // tool 名稱只是輔助 —— args 一定要帶穩定識別符，否則撈不到東西。
      action,
      namespace: this.ns, // 本店學到的 ＋ 平台 global，兩者都收
      task: ctx.task,
      mode: 'retrieve' as const, // 不過 LLM relevance gate → 更快更省
    };

    // ⚠ trigger 的四軸是 AND（實測：user_id 單軸 2 筆，加一個空 group 立刻變 0 筆）。
    // 且 trigger 沒有 recall 的 pools 機制，一次呼叫無法 OR。
    // 但 trigger 不計費 —— 所以用「扇出多次呼叫再合併」來得到我們要的 OR。
    //
    // 這裡刻意不帶 group_ids：店的隔離由 namespace 負責（它永不遮蔽 global），
    // 帶 group_ids 只會把還沒被 tag 到該 group 的 directive 濾掉。
    const [storeWide, personal] = await Promise.all([
      // ① 全店通用：不綁作者，所以每位員工都撈得到同一套方法
      this.client.memories.trigger({
        ...base,
        agent_id: ctx.agentId,
        app_id: ctx.appId ?? APP.POS,
      }),
      // ② 這個人專屬：他個人的熟練度、偏好、被糾正過的習慣
      this.client.memories.trigger({ ...base, user_id: ctx.userId }),
    ]);

    // 合併去重（同一筆可能兩邊都命中）
    const seen = new Set<string>();
    const data = [...(storeWide.data ?? []), ...(personal.data ?? [])].filter((r) =>
      seen.has(r.id) ? false : (seen.add(r.id), true),
    );
    return { data, storeWideCount: storeWide.data?.length ?? 0, personalCount: personal.data?.length ?? 0 };
  }

  // ───────────────────────── 冷路徑（15%，計費） ─────────────────────────

  /**
   * 跨池推理用。
   * 注意：search() 的多軸是 AND（交集），只有 recall() 的 pools 之間才是 OR。
   * 要「這個人的 OR 這家店的 OR 平台的」就必須用 recall + 多個 pool。
   */
  async cold(query: string, ctx: { userId: string; agentId?: AgentId; limit?: number }) {
    const pools = [
      { user_id: ctx.userId }, // L1 這個人的偏好與行為
      ...(this.storeGroupId ? [{ group_ids: [this.storeGroupId] }] : []), // L2 這家店的事實
      { app_id: APP.POS }, // L3 平台共用知識
    ];
    return this.client.memories.recall({
      query,
      pools,
      mode: 'compose',
      ...(ctx.limit ? { limit: ctx.limit } : {}),
    });
  }

  // ───────────────────────── 寫入與回饋迴路 ─────────────────────────

  /**
   * Decision Path 第 ⑦ 步：把「建議了什麼／採納了嗎／結果如何」寫回去。
   *
   * agentic: true 是必要的 —— 它才會跑第二輪 facts-only pass，
   * 產出 lesson / procedure 這兩種 directive 給 trigger 撈。不開就沒有程序記憶。
   */
  async learn(
    messages: Message[],
    ctx: { userId: string; convId: string; agentId: AgentId; appId?: AppId },
  ) {
    return this.client.memories.ingest(
      {
        messages,
        user_id: ctx.userId,
        conv_id: ctx.convId,
        agent_id: ctx.agentId,
        app_id: ctx.appId ?? APP.POS,
        namespace: this.ns,
        agentic: true,
        ...(this.storeGroupId ? { group_ids: [this.storeGroupId] } : {}),
      },
      { wait: true },
    );
  }

  /**
   * 記錄一次決策結果。三種學習要分開寫，因為修正的對象不同：
   *   adopted            → 預測校準
   *   adjusted           → 採納學習（他改成什麼？他知道什麼模型不知道？）
   *   rejected + reason  → 這是最有價值的訊號，代表模型漏掉了他腦中的脈絡
   */
  async recordOutcome(o: {
    userId: string;
    convId: string;
    agentId: AgentId;
    decision: string;
    recommended: string;
    disposition: 'adopted' | 'adjusted' | 'rejected';
    actual?: string;
    reason?: string;
    result?: string;
  }) {
    const lines = [
      `決策：${o.decision}`,
      `系統建議：${o.recommended}`,
      `處置：${o.disposition}`,
      o.actual ? `實際執行：${o.actual}` : null,
      o.reason ? `老闆/經理的理由：${o.reason}` : null,
      o.result ? `結果：${o.result}` : null,
    ].filter(Boolean);

    return this.learn(
      [
        { role: 'user', content: lines.join('\n') },
        {
          role: 'assistant',
          content:
            o.disposition === 'rejected'
              ? '記錄為未採納。理由視為高固著度事實，後續同類決策必須先套用。'
              : '記錄為已採納，納入校準。',
        },
      ],
      { userId: o.userId, convId: o.convId, agentId: o.agentId },
    );
  }

  /**
   * L3 晉升：把本店驗證有效的方法推向全平台。
   * 寫入時「不帶 namespace」→ 成為 global directive，每家店的 trigger 都收得到。
   * 但必須先過清洗守門，含具體數值就拒絕。
   */
  async promoteToPlatform(
    procedure: string,
    ctx: { userId: string; convId: string; agentId: AgentId; verifiedAtStores: number },
  ) {
    const check = sanitizeForPlatform(procedure);
    if (!check.safe) {
      throw new Error(
        `拒絕晉升：內容含可識別數值，會造成跨店洩漏 → ${check.hits.join(', ')}\n` +
          `建議改寫為方法骨架：${check.redacted}`,
      );
    }
    if (ctx.verifiedAtStores < 3) {
      throw new Error(`拒絕晉升：僅在 ${ctx.verifiedAtStores} 家店驗證，未達門檻（3）`);
    }
    // 關鍵：不帶 namespace，也不帶 group_ids → global，全平台可見
    return this.client.memories.ingest(
      {
        messages: [
          { role: 'user', content: `通用方法（已在 ${ctx.verifiedAtStores} 家店驗證）：${procedure}` },
          { role: 'assistant', content: '登錄為平台層通用程序。' },
        ],
        user_id: ctx.userId,
        conv_id: ctx.convId,
        agent_id: ctx.agentId,
        app_id: APP.POS,
        agentic: true,
      },
      { wait: true },
    );
  }
}

export { AGENT, APP, ROLE };
export type { AgentId, AppId, Role };
