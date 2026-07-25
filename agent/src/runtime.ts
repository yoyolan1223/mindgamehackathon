/**
 * Agent 執行環境。
 *
 * 這裡是記憶層與 POS 接在一起的地方：
 *
 *   POS tools
 *     └→ withDirectiveRecall(...)   每次 tool call 前撈這家店的在地規則
 *          · 與 tool 併發執行，不延遲
 *          · 失敗時用錯誤文字反查（cause-anchored recall）
 *          · fail-open、有逾時上限 —— 記憶掛掉不會讓 agent 掛掉
 *          · redactArgs 在資料離開 process 前把 PII 洗掉
 *     └→ generateText(...)
 *     └→ 事後 ingest（agentic:true）把這次的軌跡沉澱成 procedure / lesson
 *
 * 為什麼 15,000 家店撐得住：能力（agent + tools）全平台共用一套，
 * 記憶用 namespace 按店隔離。所以是「一組 agent × 15,000 個 namespace」，
 * 不是 15,000 組 agent。
 */
import { generateText, stepCountIs, type ModelMessage } from 'ai';
import { anthropic } from '@ai-sdk/anthropic';
import { MemoryClient } from '@xtraceai/memory';
import { withDirectiveRecall } from '@xtraceai/memory/ai-sdk';
import { buildPosTools } from './tools.js';
import { inferJurisdiction, RULES, type Jurisdiction } from './compliance.js';
import { renderPrioritiesForPrompt, type StorePriorities } from './priorities.js';
import { getAgent } from './agents.js';
import { storeNamespace, APP, type AppId } from './scope.js';
import type { PosAdapter } from './pos.js';

/** POS args 會帶客人姓名、電話、員工資料 —— 這些不該離開 process。 */
const PII_KEYS = /name|phone|email|address|card|ssn|dob|note/i;
const redact = (args: Record<string, unknown>) => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    // 保留 id 類 handle（它們是 tripwire 的 firing signal，必須原樣送出）
    out[k] = PII_KEYS.test(k) ? '⟨redacted⟩' : v;
  }
  return out;
};

export interface RunOptions {
  storeId: string;
  agentId: string;
  /** 操作者。決定個人層記憶與權限視圖。 */
  userId: string;
  role: 'owner' | 'manager' | 'staff';
  prompt: string;
  appId?: AppId;
  /** 店 group id（可選，用於同店成員共享） */
  storeGroupId?: string;
  model?: string;
  maxSteps?: number;
  /**
   * true = 抽掉所有寫入工具。
   * 未授權寫入時用「移除工具」而不是「prompt 勸阻」—— 後者可被繞過。
   */
  withoutWrites?: boolean;
  locale?: string;
  /** 老闆陳述的優先順序 —— axiom 等級，優先於模型自己的預設 */
  priorities?: StorePriorities | null;
}

export interface RunResult {
  text: string;
  agent: string;
  /** 這次執行中，記憶層對哪些工具注入了規則 */
  directivesFired: Array<{ id?: string; tool: string; type?: string; text?: string }>;
  steps: number;
  toolCalls: Array<{ tool: string; args: unknown }>;
  /** 有寫入嘗試時，閘門的判定結果 */
  compliance?: { blocked: boolean; estimated_cost: number; violations: any[] };
  usage?: unknown;
  ingestJobId?: string;
}

/** 把該州的實際門檻寫進 prompt —— 不讓模型憑記憶套錯州的規則。 */
function jurisdictionBrief(j: Jurisdiction) {
  const R = RULES[j];
  return [
    `管轄地：${R.label}（${j}）。以下是本店適用的實際門檻，不要用其他州的數字：`,
    `· 每日加班觸發：${R.dailyOtHours === null ? '無（該州不按日計，只按週）' : `超過 ${R.dailyOtHours} 小時`}`,
    `· 每日雙倍：${R.dailyDoubleHours === null ? '無此規則' : `超過 ${R.dailyDoubleHours} 小時`}`,
    `· 每週加班觸發：超過 ${R.weeklyOtHours} 小時`,
    `· 用餐休息門檻：班長超過 ${R.mealBreakByHours} 小時`,
    `· 連續工作：超過 ${R.consecutiveDaysLimit} 天 → ${R.consecutiveDayRemedy}`,
    `· 工作日跨距：${R.spreadOfHours === null ? '該州無 spread of hours 規定' : `超過 ${R.spreadOfHours} 小時需額外一小時最低工資`}`,
  ].join('\n');
}

/** 會寫入 POS 的工具。未授權時整組移除。 */
const WRITE_TOOLS = new Set(['publish_schedule', 'set_prep_targets']);

const LOCALE_NAME: Record<string, string> = {
  'zh-Hant': '繁體中文', 'zh-Hans': '简体中文', en: 'English',
  es: 'español', vi: 'tiếng Việt',
};

export class AgentRuntime {
  private mem: MemoryClient;

  /** 管轄地由店的城市推導，每店解析一次就快取 */
  private jurisdictions = new Map<string, Jurisdiction>();

  /** 判不出管轄地就直接失敗 —— 套錯州的規則比不檢查更危險。 */
  private async jurisdictionFor(storeId: string): Promise<Jurisdiction> {
    const hit = this.jurisdictions.get(storeId);
    if (hit) return hit;
    const r = await this.pos.getRestaurant(storeId);
    const j = inferJurisdiction(r.city);
    if (!j) {
      throw new Error(
        `Could not infer a jurisdiction from city "${r.city}". Wage-and-hour rules differ by state ` +
        `(California triggers overtime daily, New York weekly), so applying the wrong set produces ` +
        `wrong advice. Add this region to inferJurisdiction in compliance.ts.`,
      );
    }
    this.jurisdictions.set(storeId, j);
    return j;
  }

  constructor(
    private pos: PosAdapter,
    apiKey = process.env.XTRACE_API_KEY,
  ) {
    if (!apiKey) throw new Error('Missing XTRACE_API_KEY');
    this.mem = new MemoryClient({ apiKey });
  }

  async run(o: RunOptions): Promise<RunResult> {
    const def = getAgent(o.agentId);
    if (!def) throw new Error(`未知的 agent：${o.agentId}`);

    const ns = storeNamespace(o.storeId);
    const convId = `${o.agentId}-${o.storeId}-${o.userId}-${o.prompt.slice(0, 24)}`;

    // 只給這個 agent 該有的工具 —— 縮小工具面就是縮小出錯面。
    // 未授權寫入時直接移除寫入工具，模型看不到就無法呼叫。
    const jurisdiction = await this.jurisdictionFor(o.storeId);
    const all = buildPosTools(this.pos, jurisdiction);
    const granted = def.tools.filter(
      (t) => t in all && !(o.withoutWrites && WRITE_TOOLS.has(t)),
    );
    const scoped = Object.fromEntries(granted.map((t) => [t, (all as any)[t]]));

    // 記憶注入。observer 收集實際命中的規則，方便對老闆解釋「為什麼這樣建議」
    const fired: RunResult['directivesFired'] = [];
    const tools = withDirectiveRecall(
      scoped,
      this.mem,
      {
        agent_id: def.id,
        app_id: o.appId ?? APP.POS,
        namespace: ns, // 本店學到的 ＋ 平台 global，永不遮蔽 global
        task: `${def.purpose} / ${o.prompt}`,
      },
      {
        mode: 'retrieve', // 確定性、次秒級、不過 LLM gate
        timeoutMs: 1500,
        maxDirectives: 3,
        reactive: true, // 工具失敗時用錯誤文字反查真正原因
        redactArgs: redact,
        onDirectives: (ds, toolName) =>
          ds.forEach((d) =>
            fired.push({ id: (d as any).id, tool: toolName, type: d.type, text: d.text }),
          ),
      },
    );

    const toolCalls: RunResult['toolCalls'] = [];
    // 從寫入工具的回傳裡撈出閘門判定，往上傳給呼叫端
    let compliance: RunResult['compliance'];

    const res = await generateText({
      model: anthropic(o.model ?? 'claude-sonnet-5'),
      system: `${def.instructions}

當前情境：store=${o.storeId}，操作者=${o.userId}，視角=${o.role}。
${jurisdictionBrief(jurisdiction)}
所有工具呼叫的 store 參數一律用 "${o.storeId}"。今天是 ${new Date().toISOString().slice(0, 10)}。
回答語言：${LOCALE_NAME[o.locale ?? 'zh-Hant'] ?? '繁體中文'}。
${o.withoutWrites ? '你目前沒有寫入 POS 的權限，只能提出建議讓人去執行。' : ''}

視角決定你的顆粒度與時間尺度（同一個結論，三種呈現）：
· owner   → 戰略（季／年）。講金額、講瓶頸、講要不要投資。
· manager → 戰術（日／週）。講具體數字與執行動作。
· staff   → 執行（秒／分）。只給下一步一個動作，不提營收與成本。

── Operator priorities ──────────────────────────────
${renderPrioritiesForPrompt(o.priorities, o.role)}
─────────────────────────────────────────────────────`,
      prompt: o.prompt,
      tools,
      stopWhen: stepCountIs(o.maxSteps ?? 6),
      onStepFinish: ({ toolCalls: tc, toolResults }) => {
        tc.forEach((c: any) => toolCalls.push({ tool: c.toolName, args: c.input }));
        for (const r of (toolResults ?? []) as any[]) {
          const out = r?.output;
          if (out && typeof out === 'object' && 'blocked' in out && 'violations' in out) {
            compliance = {
              blocked: Boolean(out.blocked),
              estimated_cost: Number(out.estimatedCost ?? 0),
              violations: (out.violations ?? []).map((v: any) => ({
                severity: v.severity, code: v.code,
                employee_id: v.employeeId, message: v.message,
                estimated_cost: v.estimatedCost,
              })),
            };
          }
        }
      },
    });

    // 事後沉澱。agentic:true 才會產出 lesson / procedure 給下次 trigger 撈。
    let ingestJobId: string | undefined;
    try {
      const messages: ModelMessage[] = [
        { role: 'user', content: o.prompt },
        { role: 'assistant', content: res.text },
      ];
      const job = await this.mem.memories.ingest(
        {
          messages: messages as any,
          user_id: o.userId,
          conv_id: convId,
          agent_id: def.id,
          app_id: o.appId ?? APP.POS,
          namespace: ns,
          agentic: true,
          ...(o.storeGroupId ? { group_ids: [o.storeGroupId] } : {}),
        },
        { wait: false }, // 不擋使用者：背景抽取，webhook 或下次輪詢再看結果
      );
      ingestJobId = job.id;
    } catch (e) {
      // 記憶寫入失敗不該讓決策失敗
      console.warn('[runtime] memory ingest failed (this decision is unaffected):', (e as Error).message);
    }

    return {
      text: res.text,
      agent: def.id,
      directivesFired: fired,
      steps: res.steps?.length ?? 1,
      toolCalls,
      ...(compliance ? { compliance } : {}),
      usage: res.usage,
      ingestJobId,
    };
  }
}
