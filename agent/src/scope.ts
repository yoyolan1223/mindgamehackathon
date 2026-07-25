/**
 * 四軸 scope + namespace —— 把「餐廳決策大腦」架構對應到 XTrace Memory 的原生軸。
 *
 * XTrace 提供四個 scope 軸（user_id / group_ids / agent_id / app_id）加上 namespace。
 * 我們的三層記憶拓撲不需要自建隔離，全部落在這些軸上：
 *
 *   L1 人   → user_id      每位經理／員工
 *   L2 店   → namespace    store:<id>，directive 只在該店學到（但仍收得到 global）
 *             + group_ids  grp_<store>，讓同店員工互通
 *   L3 平台 → global       不帶 namespace 寫入的 directive，每家店都收得到
 *   職能    → agent_id     demand / labor / compliance / floorguide …
 *   品牌    → app_id       pos / usezpay / mealkeyway / ezcapital
 */

/** 職能 Agent —— 按決策領域切，不按角色切。 */
export const AGENT = {
  DEMAND: 'demand', // 需求預測：所有人的共同上游，單一真相來源
  LABOR: 'labor', // 排班、工時、加班
  SUPPLY: 'supply', // 備料、進貨、庫存
  MENU: 'menu', // 菜單工程、定價
  CHANNEL: 'channel', // 內用／外送／團膳結構
  FLOORGUIDE: 'floorguide', // 員工即時執行指引
  DIAGNOSTIC: 'diagnostic', // 異常歸因（唯一真正需要探索的）
  COMPLIANCE: 'compliance', // 否決者：法規守門，不產生建議
} as const;
export type AgentId = (typeof AGENT)[keyof typeof AGENT];

/** MenuSifu 品牌 —— 同一顆店大腦餵養四條產品線。 */
export const APP = {
  POS: 'pos',
  PAY: 'usezpay',
  ORDER: 'mealkeyway',
  CAPITAL: 'ezcapital',
} as const;
export type AppId = (typeof APP)[keyof typeof APP];

/** 角色 —— 只影響「看到什麼、多細、什麼語言」，不是 agent 邊界。 */
export const ROLE = {
  OWNER: 'owner', // 戰略：季／年。問「這家店值不值得投」
  MANAGER: 'manager', // 戰術＋營運：日／週。問「今天怎麼做對」
  STAFF: 'staff', // 執行：秒／分。問「下一步做什麼」
} as const;
export type Role = (typeof ROLE)[keyof typeof ROLE];

/**
 * 店的 namespace。
 * trigger 的 namespace 語意是「該 namespace 學到的 directive ＋ global」——
 * 永遠不會遮蔽 global，所以平台下發的方法一定收得到，
 * 而 A 店學到的東西不會漏到 B 店。這就是 L2/L3 的隔離與繼承，不需自建。
 */
export const storeNamespace = (storeId: string) => `store:${storeId}`;

/** 每家店一個 group，讓同店的老闆／經理／員工互通記憶。 */
export const storeGroupName = (storeId: string) => `store:${storeId}`;

/**
 * 對標 cohort group：同菜系 × 同商圈型態 × 同客單價帶。
 * 只放 k-匿名彙總，永不放單店可識別事實 —— 同商圈餐廳是直接競爭者。
 */
export const cohortGroupName = (cuisine: string, areaType: string, priceBand: string) =>
  `cohort:${cuisine}:${areaType}:${priceBand}`;

/**
 * L3 晉升前的清洗守門。
 * procedure 上流到全平台前必須剝掉具體數值／供應商／定價，只留方法骨架，
 * 否則「共享方法」會變成「洩漏資料」。這裡是硬性攔截，不靠自律。
 */
const LEAKY = [
  /\$\s?[\d,]+(\.\d+)?/g, // 金額
  /\b\d{3}-\d{3}-\d{4}\b/g, // 電話
  /\b\d+(\.\d+)?\s?%/g, // 具體百分比
];

export interface SanitizeResult {
  safe: boolean;
  hits: string[];
  redacted: string;
}

export function sanitizeForPlatform(text: string): SanitizeResult {
  const hits: string[] = [];
  let redacted = text;
  for (const re of LEAKY) {
    const found = text.match(re);
    if (found) {
      hits.push(...found);
      redacted = redacted.replace(re, '⟨redacted⟩');
    }
  }
  return { safe: hits.length === 0, hits, redacted };
}
