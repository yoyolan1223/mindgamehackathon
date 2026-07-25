/**
 * Decision Registry —— 決策登錄表。
 *
 * 這不只是文件。實測發現 directive 是「符號錨定」的：
 * trigger 打的是 symbol tripwire，而 args 裡的穩定識別符才是 firing signal。
 * 所以每個決策的 `tool` 名稱與 args 的 handle 必須是**穩定不變**的識別符 ——
 * 這張表就是 tripwire 的符號字典，是系統的必要元件。
 */
import { AGENT, ROLE, type AgentId, type Role } from './scope.js';

export interface DecisionDef {
  key: string;
  /** tripwire 符號。永遠不要改，改了等於失去所有既有 directive。 */
  tool: string;
  /** 老闆的話，不是系統的話。 */
  question: string;
  agentId: AgentId;
  /** 誰執行 */
  owner: Role;
  /** 最晚何時要決定 */
  leadTime: string;
  /** 錯多 vs 錯少，決定模型該往哪邊偏 */
  asymmetry: { direction: 'over' | 'under' | 'neutral'; why: string };
  /** 不可跨越的線 */
  guardrails: string[];
  /** 產生 args 的穩定 handle */
  buildArgs: (input: Record<string, string>) => Record<string, unknown>;
  /** UI 要問哪些欄位 */
  inputs: Array<{ name: string; label: string; placeholder: string }>;
}

export const DECISIONS: DecisionDef[] = [
  {
    key: 'labor.foh',
    tool: 'schedule_front_of_house',
    question: '這個時段前場要排幾個人？',
    agentId: AGENT.LABOR,
    owner: ROLE.MANAGER,
    leadTime: '7–14 天（班表法規需提前公告）；當日可微調',
    asymmetry: {
      direction: 'under',
      why: '排少的損失遠大於排多：出餐慢→負評→翻桌率降→小費少→離職（替換成本 $2,000–6,000）。模型應偏保守。',
    },
    guardrails: ['每日超 8 小時觸發加班', '第 5 小時前必須給用餐休息', '不得低於最低出餐品質人數'],
    buildArgs: (i) => ({ store: i.store, weekday: i.weekday, hour: Number(i.hour) }),
    inputs: [
      { name: 'weekday', label: '星期', placeholder: 'friday' },
      { name: 'hour', label: '時段（24h）', placeholder: '19' },
    ],
  },
  {
    key: 'supply.par',
    tool: 'prep_par_levels',
    question: '明天這道菜要備多少份？',
    agentId: AGENT.SUPPLY,
    owner: ROLE.MANAGER,
    leadTime: '前一晚或當日開店前',
    asymmetry: {
      direction: 'over',
      why: '與排班相反：多備就是丟掉。生鮮保存期 2–3 天，浪費普遍佔食材成本 4–10%。模型應偏積極。',
    },
    guardrails: ['不得低於安全庫存', '生鮮不得跨保存期備料'],
    buildArgs: (i) => ({ store: i.store, dish: i.dish, date: i.date }),
    inputs: [
      { name: 'dish', label: '菜品代號', placeholder: 'stirfry_beef_egg' },
      { name: 'date', label: '日期', placeholder: '2026-07-26' },
    ],
  },
  {
    key: 'floor.course',
    tool: 'fire_course_order',
    question: '這桌的菜該怎麼叫、什麼時候出？',
    agentId: AGENT.FLOORGUIDE,
    owner: ROLE.STAFF,
    leadTime: '即時（秒）',
    asymmetry: {
      direction: 'neutral',
      why: '中餐分批上菜：冷盤→熱炒→湯。順序錯了客人體感差，但可即時補救。',
    },
    guardrails: ['熱炒不得早於冷盤', '湯品不得先出'],
    buildArgs: (i) => ({ store: i.store, table: i.table, party_size: Number(i.party || 0) }),
    inputs: [
      { name: 'table', label: '桌號', placeholder: 'A7' },
      { name: 'party', label: '人數', placeholder: '4' },
    ],
  },
  {
    key: 'floor.upsell',
    tool: 'staff_upsell_prompt',
    question: '這桌可以推什麼加點？',
    agentId: AGENT.FLOORGUIDE,
    owner: ROLE.STAFF,
    leadTime: '即時（秒）',
    asymmetry: { direction: 'neutral', why: '零成本增收；推錯只是不成交，但推得太硬會傷體驗。' },
    guardrails: ['不得對已表明預算的客人硬推', '過敏原必須先確認'],
    buildArgs: (i) => ({ store: i.store, table: i.table, ordered: i.ordered }),
    inputs: [
      { name: 'table', label: '桌號', placeholder: 'A7' },
      { name: 'ordered', label: '已點（逗號分隔）', placeholder: 'mapo_tofu, rice' },
    ],
  },
];

export const byKey = (k: string) => DECISIONS.find((d) => d.key === k);
