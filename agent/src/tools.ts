/**
 * POS 工具層。
 *
 * 兩條鐵律，都來自實測：
 *
 * ① 工具名稱與 args 的 handle 必須是**穩定識別符**。
 *    trigger 打的是 symbol tripwire，args 裡的具體 handle（store / itemId / weekStart）
 *    才是 firing signal。改名等於丟掉所有既有 directive。
 *
 * ② 寫入類工具一律先過 Compliance 閘門，而且閘門在工具內部、不在 prompt 裡。
 *    放在 prompt 裡等於可被繞過。
 */
import { tool } from 'ai';
import { z } from 'zod';
import type { PosAdapter, Shift } from './pos.js';
import { checkSchedule, auditActuals, summarize, isBlocked, type Jurisdiction } from './compliance.js';

const StoreArg = z.object({ store: z.string().describe('店代號，穩定識別符') });
const Range = StoreArg.extend({
  from: z.string().describe('ISO 起始時間'),
  to: z.string().describe('ISO 結束時間'),
});

export function buildPosTools(pos: PosAdapter, jurisdiction: Jurisdiction) {
  return {
    // ── 讀取 ────────────────────────────────────────────────
    get_sales_buckets: tool({
      description:
        '分時段的「單數」與淨營收。做需求預測與排班的基礎資料。' +
        '⚠ 若平台沒有 party_size 欄位，covers 等於「訂單/帳單數」而非「來客人數」—— ' +
        '一桌四人只會算 1。排班時要換算，不要直接把 covers 當人數。',
      inputSchema: Range,
      execute: async ({ store, from, to }) => pos.getSalesBuckets(store, from, to),
    }),

    get_item_sales: tool({
      description: '品項銷量、營收與食材成本。菜單工程（毛利 × 銷量四象限）用這個。',
      inputSchema: Range,
      execute: async ({ store, from, to }) => pos.getItemSales(store, from, to),
    }),

    get_labor_actuals: tool({
      description: '實際打卡工時，含用餐休息紀錄。合規體檢與人力成本計算用。',
      inputSchema: Range,
      execute: async ({ store, from, to }) => {
        const actuals = await pos.getLaborActuals(store, from, to);
        // 讀的時候就順手體檢 —— 漏給休息一旦發生無法補救，越早知道越好
        return { actuals, complianceAudit: summarize(auditActuals(actuals, jurisdiction), jurisdiction) };
      },
    }),

    get_schedule: tool({
      description: '取得某週現行班表。',
      inputSchema: StoreArg.extend({ weekStart: z.string().describe('該週起始日 YYYY-MM-DD') }),
      execute: async ({ store, weekStart }) => pos.getSchedule(store, weekStart),
    }),

    get_inventory: tool({
      description: '庫存現況，含保存期天數。備料與進貨決策用。',
      inputSchema: StoreArg,
      execute: async ({ store }) => pos.getInventory(store),
    }),

    get_reservations: tool({
      description: '某日訂位與候位，含 no-show。短期需求修正用。',
      inputSchema: StoreArg.extend({ date: z.string().describe('YYYY-MM-DD') }),
      execute: async ({ store, date }) => pos.getReservations(store, date),
    }),

    get_channel_mix: tool({
      description: '通道結構與抽成率（內用／外帶／自有外送／三方外送／團膳）。毛利稀釋分析用。',
      inputSchema: Range,
      execute: async ({ store, from, to }) => pos.getChannelMix(store, from, to),
    }),

    get_feedback: tool({
      description: '客戶回饋原文。抱怨群聚是營收下滑的領先指標，早 2–4 週出現。',
      inputSchema: Range,
      execute: async ({ store, from, to }) => pos.getFeedback(store, from, to),
    }),

    get_kitchen_timings: tool({
      description: '下單到出餐的分鐘數中位數。這是廚房產能上限的量測 —— 尖峰營收的真正天花板。',
      inputSchema: Range,
      execute: async ({ store, from, to }) => pos.getKitchenTimings(store, from, to),
    }),

    // ── 檢查（唯讀，但是寫入前的必經步驟） ──────────────────
    check_schedule_compliance: tool({
      description:
        '對一份提議班表做加州工資工時檢查。回傳 blocked=true 時該班表不可發布。' +
        '這是確定性規則，不是建議 —— 不要試圖說服它。',
      inputSchema: StoreArg.extend({
        shifts: z.array(
          z.object({
            employeeId: z.string(),
            station: z.enum(['foh', 'boh', 'bar', 'dish']),
            start: z.string(),
            end: z.string(),
            hourlyRate: z.number(),
          }),
        ),
      }),
      execute: async ({ shifts }) => summarize(checkSchedule(shifts as Shift[], jurisdiction), jurisdiction),
    }),

    // ── 寫入（閘門在工具內部，繞不過） ──────────────────────
    publish_schedule: tool({
      description:
        '發布班表到 POS。內部會強制執行合規檢查，有 block 級違規時直接拒絕寫入。',
      inputSchema: StoreArg.extend({
        weekStart: z.string(),
        shifts: z.array(
          z.object({
            employeeId: z.string(),
            station: z.enum(['foh', 'boh', 'bar', 'dish']),
            start: z.string(),
            end: z.string(),
            hourlyRate: z.number(),
          }),
        ),
      }),
      execute: async ({ store, weekStart, shifts }) => {
        const violations = checkSchedule(shifts as Shift[], jurisdiction);
        if (isBlocked(violations)) {
          // 閘門在這裡，不在 prompt 裡 —— 模型無法繞過
          return {
            ok: false,
            refused: true,
            reason: 'compliance_block',
            ...summarize(violations, jurisdiction),
            hint: '修正 block 級違規後再送。不要重試同一份班表。',
          };
        }
        const res = await pos.publishSchedule(store, weekStart, shifts as Shift[]);
        return { ...res, ...summarize(violations, jurisdiction) };
      },
    }),

    set_prep_targets: tool({
      description: '設定某日備料目標量。備料的不對稱方向與排班相反：多備就是丟掉。',
      inputSchema: StoreArg.extend({
        date: z.string(),
        targets: z.array(z.object({ itemId: z.string(), qty: z.number() })),
      }),
      execute: async ({ store, date, targets }) => pos.setPrepTargets(store, date, targets),
    }),
  };
}

export type PosTools = ReturnType<typeof buildPosTools>;
export type ToolName = keyof PosTools;
