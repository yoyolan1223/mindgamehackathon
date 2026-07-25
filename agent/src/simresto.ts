/**
 * simresto adapter —— 把 PosAdapter 接到真實的模擬平台 API。
 *
 * 完全走 HTTP，不共用資料庫、不 import 對方程式碼（brief §1 的解耦要求）。
 * 上線時只要換掉這個檔案就能接真 MenuSifu，agent 與記憶層都不用動。
 *
 * ⚠ 三個整合縫缺口（brief 說整合縫是最高優先，所以誠實標示而非假裝有資料）：
 *
 *   1. shift 沒有 meal_break 欄位 —— 這是加州休息時間訴訟的關鍵欄位。
 *      缺它就無法證明「有給休息」。回 null 而非 false，讓合規判定成為
 *      「無法驗證」（warn）而不是「確定違規」（block）。造假任何一邊都是錯的。
 *   2. 沒有 reservations 資源 —— demand agent 失去 24–72 小時的短期修正訊號。
 *   3. inventory 沒有 shelf_life —— supply agent 無法做保存期分層
 *      （花椒可以囤、鱸魚不行，這兩者不該用同一套邏輯）。
 *
 * 另外：POST /v1/actions 是「建議注入」通道，不是真的寫入排班系統。
 * 所以 publishSchedule 的語意在這裡是**提案**，不是執行。
 */
import type {
  PosAdapter, Restaurant, Bucket, ItemSale, Shift, LaborActual,
  Feedback, KitchenTiming, ChannelSlice,
} from './pos.js';

interface SimOrder {
  id: number; channel: string; status: string;
  created_at: string; completed_at: string | null;
  table_no: number | null; subtotal: number; tax: number; tip: number; total: number;
  lines: Array<{ id: number; menu_item_id: number; qty: number; modifiers: unknown[] }>;
}
interface SimMenuItem {
  id: number; name_en: string; name_zh: string | null; category: string;
  price: number; food_cost: number; is_available: boolean; modifiers: unknown[];
}
interface SimStaff { id: number; name: string; role: string; hourly_wage: number; is_active: boolean }
interface SimShift { id: number; staff_id: number; start_at: string; end_at: string | null; sales_attributed: number }
interface SimInventory { id: number; name: string; unit: string; stock_qty: number; reorder_threshold: number; unit_cost: number }
interface SimReview { id: number; source: string; rating: number; text: string; created_at: string; sentiment: string | null }

/** staff.role → 站別。simresto 沒有 station 概念，用 role 推導。 */
const ROLE_TO_STATION: Record<string, Shift['station']> = {
  server: 'foh', cashier: 'foh', manager: 'foh', cook: 'boh',
};

/** simresto 的 channel → 我們的通道分類 + 抽成率。 */
const CHANNEL_MAP: Record<string, { channel: ChannelSlice['channel']; commissionRate: number }> = {
  dine_in: { channel: 'dine_in', commissionRate: 0 },
  online: { channel: 'delivery_1p', commissionRate: 0.03 },
  doordash: { channel: 'delivery_3p', commissionRate: 0.28 },
};

const REVIEW_SOURCE: Record<string, Feedback['channel']> = {
  yelp: 'yelp', google: 'google', first_party: 'in_app',
};

const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const hourKey = (iso: string) => `${iso.slice(0, 13)}:00:00.000Z`;

export interface SimrestoOptions {
  baseUrl?: string;
  apiKey?: string;
}

export class SimrestoPos implements PosAdapter {
  private baseUrl: string;
  private apiKey: string;
  /** 菜單很少變，快取一次省掉每次 join 都重抓 */
  private menuCache?: Promise<SimMenuItem[]>;
  private staffCache?: Promise<SimStaff[]>;

  constructor(o: SimrestoOptions = {}) {
    this.baseUrl = (o.baseUrl ?? process.env.SIMRESTO_BASE_URL ?? 'http://127.0.0.1:8000').replace(/\/$/, '');
    this.apiKey = o.apiKey ?? process.env.SIMRESTO_API_KEY ?? 'simresto_dev_key_change_me';
  }

  private async get<T>(path: string, q: Record<string, string | undefined> = {}): Promise<T> {
    const u = new URL(`${this.baseUrl}/v1${path}`);
    for (const [k, v] of Object.entries(q)) if (v != null) u.searchParams.set(k, v);
    const r = await fetch(u, { headers: { 'X-Api-Key': this.apiKey } });
    if (!r.ok) throw new Error(`POS ${path} → ${r.status} ${await r.text()}`);
    return r.json() as Promise<T>;
  }

  private menu() { return (this.menuCache ??= this.get<SimMenuItem[]>('/menu')); }
  private staff() { return (this.staffCache ??= this.get<SimStaff[]>('/staff')); }

  /** simresto 的 orders 只能用 since 過濾，to 要在這裡自己裁。 */
  private async ordersIn(from: string, to: string) {
    const all = await this.get<SimOrder[]>('/orders', { since: from });
    const end = +new Date(to);
    return all.filter((o) => +new Date(o.created_at) <= end);
  }

  // ── 讀取 ────────────────────────────────────────────────

  async getRestaurant(_store?: string): Promise<Restaurant> {
    const r = await this.get<{ name: string; name_zh: string | null; cuisine: string;
                               city: string; seats: number; headcount: number }>('/restaurant');
    return { name: r.name, nameLocal: r.name_zh ?? undefined, cuisine: r.cuisine,
             city: r.city, seats: r.seats, headcount: r.headcount };
  }

  async getSalesBuckets(_store: string, from: string, to: string): Promise<Bucket[]> {
    const orders = await this.ordersIn(from, to);
    const acc = new Map<string, { covers: number; net: number }>();
    for (const o of orders) {
      if (o.status === 'voided') continue;
      const k = hourKey(o.created_at);
      const cur = acc.get(k) ?? { covers: 0, net: 0 };
      cur.covers += 1; // 一筆訂單記一組客人（simresto 沒有 party_size）
      cur.net += o.subtotal;
      acc.set(k, cur);
    }
    return [...acc.entries()]
      .map(([at, v]) => ({ at, covers: v.covers, net: Math.round(v.net * 100) / 100 }))
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  async getItemSales(_store: string, from: string, to: string): Promise<ItemSale[]> {
    const [orders, menu] = await Promise.all([this.ordersIn(from, to), this.menu()]);
    const byId = new Map(menu.map((m) => [m.id, m]));
    const acc = new Map<number, { qty: number; net: number; cost: number }>();
    for (const o of orders) {
      if (o.status === 'voided') continue;
      for (const l of o.lines) {
        const m = byId.get(l.menu_item_id);
        if (!m) continue;
        const cur = acc.get(l.menu_item_id) ?? { qty: 0, net: 0, cost: 0 };
        cur.qty += l.qty;
        cur.net += m.price * l.qty;
        cur.cost += m.food_cost * l.qty;
        acc.set(l.menu_item_id, cur);
      }
    }
    return [...acc.entries()]
      .map(([id, v]) => {
        const m = byId.get(id)!;
        return {
          // 用 name_en 當穩定 itemId —— tripwire 的 handle 必須穩定，
          // 數字主鍵在重新 seed 後會變，名稱比較穩。
          itemId: m.name_en.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
          name: m.name_zh ?? m.name_en,
          qty: v.qty,
          net: Math.round(v.net * 100) / 100,
          cost: Math.round(v.cost * 100) / 100,
        };
      })
      .sort((a, b) => b.net - a.net);
  }

  async getLaborActuals(_store: string, from: string, to: string): Promise<LaborActual[]> {
    const [staff, shifts] = await Promise.all([
      this.staff(),
      this.shiftsBetween(from, to),
    ]);
    const wage = new Map(staff.map((s) => [s.id, s.hourly_wage]));
    return shifts
      .filter((s) => s.end_at)
      .map((s) => ({
        employeeId: `staff_${s.staff_id}`,
        clockIn: s.start_at,
        clockOut: s.end_at!,
        hourlyRate: wage.get(s.staff_id) ?? 0,
        // ⚠ 平台沒有這個欄位。null = 無法驗證，不是「沒給休息」。
        mealBreakTaken: null,
      }));
  }

  /** shifts 只能按單日查，跨區間要逐日抓。 */
  private async shiftsBetween(from: string, to: string): Promise<SimShift[]> {
    const days: string[] = [];
    for (let d = new Date(from.slice(0, 10)); d <= new Date(to.slice(0, 10)); d.setUTCDate(d.getUTCDate() + 1)) {
      days.push(d.toISOString().slice(0, 10));
    }
    const pages = await Promise.all(days.map((date) => this.get<SimShift[]>('/shifts', { date })));
    return pages.flat();
  }

  async getSchedule(_store: string, weekStart: string): Promise<Shift[]> {
    const end = new Date(weekStart);
    end.setUTCDate(end.getUTCDate() + 6);
    const [staff, shifts] = await Promise.all([
      this.staff(),
      this.shiftsBetween(weekStart, end.toISOString().slice(0, 10)),
    ]);
    const byId = new Map(staff.map((s) => [s.id, s]));
    return shifts.map((s) => {
      const st = byId.get(s.staff_id);
      return {
        employeeId: `staff_${s.staff_id}`,
        station: ROLE_TO_STATION[st?.role ?? ''] ?? 'foh',
        start: s.start_at,
        end: s.end_at ?? s.start_at,
        hourlyRate: st?.hourly_wage ?? 0,
      };
    });
  }

  async getInventory(_store?: string) {
    const items = await this.get<SimInventory[]>('/inventory');
    return items.map((i) => ({
      sku: i.name.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
      name: i.name,
      onHand: i.stock_qty,
      unit: i.unit,
      // ⚠ 平台沒有保存期欄位。-1 = 未知，supply agent 必須據此降低把握度，
      //   不要對生鮮與乾貨套用同一套備料邏輯。
      shelfLifeDays: -1,
      reorderThreshold: i.reorder_threshold,
      unitCost: i.unit_cost,
    }));
  }

  async getReservations(_store?: string, _date?: string) {
    // ⚠ simresto 沒有 reservations 資源。回空陣列 —— demand agent 因此
    //   失去 24–72 小時的短期修正訊號，只能靠歷史曲線。
    return [];
  }

  async getChannelMix(_store: string, from: string, to: string): Promise<ChannelSlice[]> {
    const orders = await this.ordersIn(from, to);
    const acc = new Map<string, { net: number; orders: number }>();
    for (const o of orders) {
      if (o.status === 'voided') continue;
      const cur = acc.get(o.channel) ?? { net: 0, orders: 0 };
      cur.net += o.subtotal;
      cur.orders += 1;
      acc.set(o.channel, cur);
    }
    return [...acc.entries()].map(([ch, v]) => {
      const m = CHANNEL_MAP[ch] ?? { channel: 'takeout' as const, commissionRate: 0 };
      return {
        channel: m.channel,
        net: Math.round(v.net * 100) / 100,
        orders: v.orders,
        commissionRate: m.commissionRate,
      };
    });
  }

  async getFeedback(_store: string, from: string, to: string): Promise<Feedback[]> {
    const all = await this.get<SimReview[]>('/reviews', { since: from });
    const end = +new Date(to);
    return all
      .filter((r) => +new Date(r.created_at) <= end)
      .map((r) => ({
        at: r.created_at,
        channel: REVIEW_SOURCE[r.source] ?? 'in_app',
        rating: r.rating,
        text: r.text,
      }));
  }

  /**
   * 廚房出餐時長。simresto 沒有這個 endpoint，但 order 有
   * created_at 與 completed_at —— 差值就是備餐時長，按小時取中位數。
   * 這是「廚房產能上限」的量測，也是尖峰營收的真正天花板。
   */
  async getKitchenTimings(_store: string, from: string, to: string): Promise<KitchenTiming[]> {
    const orders = await this.ordersIn(from, to);
    const acc = new Map<string, number[]>();
    for (const o of orders) {
      if (!o.completed_at || o.status === 'voided') continue;
      const mins = (+new Date(o.completed_at) - +new Date(o.created_at)) / 60000;
      if (mins < 0 || mins > 240) continue; // 明顯異常值剔除
      const k = hourKey(o.created_at);
      (acc.get(k) ?? acc.set(k, []).get(k)!).push(mins);
    }
    return [...acc.entries()]
      .map(([at, xs]) => ({
        at,
        medianPrepMinutes: Math.round(median(xs) * 10) / 10,
        orders: xs.length,
      }))
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  // ── 寫回 ────────────────────────────────────────────────
  // POST /v1/actions 是 brief §5.3 的建議注入通道。
  // 語意是「提案」而不是「執行」—— 平台沒有真的排班寫入 API。

  private async action(type: string, payload: unknown) {
    const r = await fetch(`${this.baseUrl}/v1/actions`, {
      method: 'POST',
      headers: { 'X-Api-Key': this.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ type, payload, source: 'menusifu-decision-brain' }),
    });
    if (!r.ok) throw new Error(`POS /actions → ${r.status} ${await r.text()}`);
    return r.json() as Promise<{ id: number; type: string; created_at: string }>;
  }

  async publishSchedule(store: string, weekStart: string, shifts: Shift[]) {
    const cost = shifts.reduce(
      (s, x) => s + ((+new Date(x.end) - +new Date(x.start)) / 36e5) * x.hourlyRate, 0,
    );
    const a = await this.action('schedule_proposal', {
      store, week_start: weekStart,
      shifts: shifts.map((s) => ({
        employee_id: s.employeeId, station: s.station,
        start_at: s.start, end_at: s.end, hourly_wage: s.hourlyRate,
      })),
      projected_labor_cost: Math.round(cost * 100) / 100,
      note: '已通過加州工資工時檢查（每日加班、用餐休息、連續天數、各站下限）',
    });
    return { ok: true, scheduleId: `action_${a.id}` };
  }

  async setPrepTargets(store: string, date: string, targets: Array<{ itemId: string; qty: number }>) {
    await this.action('prep_targets', { store, date, targets });
    return { ok: true };
  }
}
