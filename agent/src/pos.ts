/**
 * MenuSifu POS 介接契約。
 *
 * 這是 agent 與餐廳系統之間唯一的邊界 —— agent 不直接碰 HTTP，
 * 換 POS、換版本、換品牌只要換 adapter，agent 與記憶層完全不動。
 *
 * ⚠ 真實 endpoint 待填。目前提供 MockPos 讓整條 agent 迴路可以先跑起來。
 *   要接真的，實作 PosAdapter 即可（見檔尾 HttpPos 骨架）。
 */

export interface Bucket {
  /** ISO 時間，該時段起點 */
  at: string;
  covers: number;
  net: number;
}

export interface ItemSale {
  itemId: string;
  name: string;
  qty: number;
  net: number;
  /** 食材成本，用於菜單工程的毛利軸 */
  cost: number;
}

export interface Shift {
  employeeId: string;
  station: 'foh' | 'boh' | 'bar' | 'dish';
  start: string;
  end: string;
  hourlyRate: number;
}

export interface LaborActual {
  employeeId: string;
  clockIn: string;
  clockOut: string;
  hourlyRate: number;
  /**
   * 是否有記錄到用餐休息 —— 加州訴訟的關鍵欄位。
   * null = 平台沒有提供這個欄位，「無法驗證」。
   * 不要用 false 代替 null：那會把「查不到」謊報成「確定違規」。
   */
  mealBreakTaken: boolean | null;
}

export interface Feedback {
  at: string;
  channel: 'google' | 'yelp' | 'in_app' | 'delivery';
  rating: number;
  text: string;
}

export interface KitchenTiming {
  at: string;
  /** 下單到出餐的分鐘數中位數 —— 廚房產能上限的量測 */
  medianPrepMinutes: number;
  orders: number;
}

export interface ChannelSlice {
  channel: 'dine_in' | 'takeout' | 'delivery_1p' | 'delivery_3p' | 'catering';
  net: number;
  orders: number;
  /** 第三方抽成，內用為 0 */
  commissionRate: number;
}

export interface Restaurant {
  name: string;
  nameLocal?: string;
  cuisine: string;
  /** 用來推導管轄地 —— 加州與紐約的工時規則實質不同 */
  city: string;
  seats: number;
  headcount: number;
}

export interface PosAdapter {
  /** 店的基本資料。管轄地由 city 推導。 */
  getRestaurant(storeId: string): Promise<Restaurant>;
  /** 分時段客數與淨營收 */
  getSalesBuckets(storeId: string, from: string, to: string): Promise<Bucket[]>;
  /** 品項銷量與成本 */
  getItemSales(storeId: string, from: string, to: string): Promise<ItemSale[]>;
  /** 實際打卡工時（含休息紀錄） */
  getLaborActuals(storeId: string, from: string, to: string): Promise<LaborActual[]>;
  /** 現行班表 */
  getSchedule(storeId: string, weekStart: string): Promise<Shift[]>;
  /** 庫存現況 */
  /** shelfLifeDays 為 -1 表示平台未提供保存期，備料邏輯必須據此降低把握度。 */
  getInventory(storeId: string): Promise<Array<{ sku: string; name: string; onHand: number; unit: string; shelfLifeDays: number }>>;
  /** 訂位與候位 */
  getReservations(storeId: string, date: string): Promise<Array<{ at: string; partySize: number; status: 'booked' | 'seated' | 'no_show' }>>;
  /** 通道結構 */
  getChannelMix(storeId: string, from: string, to: string): Promise<ChannelSlice[]>;
  /** 客戶回饋 */
  getFeedback(storeId: string, from: string, to: string): Promise<Feedback[]>;
  /** 廚房出餐時長 */
  getKitchenTimings(storeId: string, from: string, to: string): Promise<KitchenTiming[]>;

  // ── 寫入（都必須先過 Compliance 閘門） ──
  publishSchedule(storeId: string, weekStart: string, shifts: Shift[]): Promise<{ ok: boolean; scheduleId: string }>;
  setPrepTargets(storeId: string, date: string, targets: Array<{ itemId: string; qty: number }>): Promise<{ ok: boolean }>;
}

// ─────────────────────────────────────────────────────────────
// Mock：讓 agent 迴路今天就能跑。數字刻意帶入我們討論過的矽谷特徵：
// 週一午餐塌陷（RTO 只要求二～四）、週五晚尖峰壓縮、廚房產能撞頂。
// ─────────────────────────────────────────────────────────────

const seeded = (n: number) => (Math.sin(n * 12.9898) * 43758.5453) % 1;

export class MockPos implements PosAdapter {
  async getRestaurant(): Promise<Restaurant> {
    return { name: 'Demo Sichuan SV', nameLocal: '矽谷示範川菜館', cuisine: 'Asian',
             city: 'Sunnyvale, CA', seats: 62, headcount: 11 };
  }

  async getSalesBuckets(_s: string, from: string, to: string) {
    const out: Bucket[] = [];
    const start = new Date(from);
    const hours = Math.max(1, Math.round((+new Date(to) - +start) / 36e5));
    for (let i = 0; i < hours; i++) {
      const t = new Date(+start + i * 36e5);
      const h = t.getUTCHours();
      const dow = t.getUTCDay();
      if (h < 11 || h > 21) continue;
      const lunch = h >= 11 && h <= 14;
      // 週一(1)/週五(5) 午餐塌陷 —— 辦公商圈的 RTO 效應
      const rto = lunch && (dow === 1 || dow === 5) ? 0.55 : 1;
      // 週五晚間尖峰壓縮
      const fri = dow === 5 && h >= 19 && h <= 20 ? 1.45 : 1;
      const base = lunch ? 42 : h >= 18 && h <= 20 ? 68 : 24;
      const covers = Math.round(base * rto * fri * (1 + seeded(i) * 0.12));
      out.push({ at: t.toISOString(), covers, net: Math.round(covers * 28.4) });
    }
    return out;
  }

  async getItemSales() {
    return [
      { itemId: 'stirfry_beef_egg', name: '滑蛋牛肉', qty: 312, net: 5772, cost: 1810 },
      { itemId: 'mapo_tofu', name: '麻婆豆腐', qty: 288, net: 4032, cost: 806 },
      { itemId: 'dandan_noodle', name: '擔擔麵', qty: 265, net: 3710, cost: 742 },
      { itemId: 'peking_duck', name: '烤鴨', qty: 41, net: 2665, cost: 1490 },
      { itemId: 'seabass_steam', name: '清蒸鱸魚', qty: 26, net: 1560, cost: 1040 },
      { itemId: 'rice', name: '白飯', qty: 690, net: 1380, cost: 138 },
    ];
  }

  async getLaborActuals() {
    return [
      { employeeId: 'e_101', clockIn: '2026-07-24T10:45:00Z', clockOut: '2026-07-24T22:10:00Z', hourlyRate: 19.2, mealBreakTaken: false },
      { employeeId: 'e_102', clockIn: '2026-07-24T16:00:00Z', clockOut: '2026-07-24T22:00:00Z', hourlyRate: 18.5, mealBreakTaken: true },
      { employeeId: 'e_103', clockIn: '2026-07-24T11:00:00Z', clockOut: '2026-07-24T20:30:00Z', hourlyRate: 21.0, mealBreakTaken: true },
    ];
  }

  async getSchedule() {
    return [
      { employeeId: 'e_101', station: 'foh' as const, start: '2026-07-31T11:00:00Z', end: '2026-07-31T22:00:00Z', hourlyRate: 19.2 },
      { employeeId: 'e_102', station: 'foh' as const, start: '2026-07-31T17:00:00Z', end: '2026-07-31T22:00:00Z', hourlyRate: 18.5 },
      { employeeId: 'e_103', station: 'boh' as const, start: '2026-07-31T11:00:00Z', end: '2026-07-31T21:00:00Z', hourlyRate: 21.0 },
    ];
  }

  async getInventory() {
    return [
      { sku: 'beef_sliced', name: '牛肉片', onHand: 14, unit: 'kg', shelfLifeDays: 2 },
      { sku: 'tofu_soft', name: '嫩豆腐', onHand: 30, unit: 'box', shelfLifeDays: 3 },
      { sku: 'seabass', name: '鱸魚', onHand: 6, unit: 'ea', shelfLifeDays: 1 },
      { sku: 'sichuan_pepper', name: '花椒', onHand: 2.2, unit: 'kg', shelfLifeDays: 365 },
    ];
  }

  async getReservations() {
    return [
      { at: '2026-07-31T18:30:00Z', partySize: 4, status: 'booked' as const },
      { at: '2026-07-31T19:00:00Z', partySize: 6, status: 'booked' as const },
      { at: '2026-07-31T19:00:00Z', partySize: 2, status: 'booked' as const },
      { at: '2026-07-31T19:30:00Z', partySize: 8, status: 'booked' as const },
      { at: '2026-07-31T20:00:00Z', partySize: 3, status: 'no_show' as const },
    ];
  }

  async getChannelMix() {
    return [
      { channel: 'dine_in' as const, net: 41200, orders: 1480, commissionRate: 0 },
      { channel: 'takeout' as const, net: 9800, orders: 470, commissionRate: 0 },
      { channel: 'delivery_3p' as const, net: 18600, orders: 690, commissionRate: 0.28 },
      { channel: 'delivery_1p' as const, net: 3100, orders: 118, commissionRate: 0.03 },
      { channel: 'catering' as const, net: 5400, orders: 12, commissionRate: 0 },
    ];
  }

  async getFeedback() {
    return [
      { at: '2026-07-18T20:10:00Z', channel: 'google' as const, rating: 3, text: '菜好吃但等了快 40 分鐘' },
      { at: '2026-07-19T19:50:00Z', channel: 'yelp' as const, rating: 2, text: '週五晚上等太久，上菜順序也亂' },
      { at: '2026-07-22T20:05:00Z', channel: 'google' as const, rating: 3, text: '等很久才上菜' },
      { at: '2026-07-24T19:40:00Z', channel: 'in_app' as const, rating: 2, text: '出餐太慢，湯先上了' },
      { at: '2026-07-25T20:15:00Z', channel: 'google' as const, rating: 5, text: '花椒很正，是真的川味' },
    ];
  }

  async getKitchenTimings() {
    return [
      { at: '2026-07-24T18:00:00Z', medianPrepMinutes: 14, orders: 52 },
      { at: '2026-07-24T19:00:00Z', medianPrepMinutes: 23, orders: 71 },
      { at: '2026-07-24T20:00:00Z', medianPrepMinutes: 21, orders: 64 },
      { at: '2026-07-24T21:00:00Z', medianPrepMinutes: 13, orders: 30 },
    ];
  }

  async publishSchedule(_s: string, weekStart: string) {
    return { ok: true, scheduleId: `sched_mock_${weekStart}` };
  }
  async setPrepTargets() {
    return { ok: true };
  }
}

/**
 * 接真實 API 時的骨架。填入 MenuSifu 的 base URL、認證方式與路徑即可。
 * 注意：這一層要負責重試與逾時，agent 不該處理 HTTP 細節。
 */
export class HttpPos implements PosAdapter {
  constructor(private cfg: { baseUrl: string; token: string }) {}
  getRestaurant(s: string) { return this.get<Restaurant>('/v1/restaurant', { store: s }); }
  private async get<T>(path: string, q: Record<string, string> = {}): Promise<T> {
    const u = new URL(path, this.cfg.baseUrl);
    Object.entries(q).forEach(([k, v]) => u.searchParams.set(k, v));
    const r = await fetch(u, { headers: { authorization: `Bearer ${this.cfg.token}` } });
    if (!r.ok) throw new Error(`POS ${path} → ${r.status} ${await r.text()}`);
    return r.json() as Promise<T>;
  }
  getSalesBuckets(s: string, from: string, to: string) { return this.get<Bucket[]>('/v1/sales/buckets', { store: s, from, to }); }
  getItemSales(s: string, from: string, to: string) { return this.get<ItemSale[]>('/v1/sales/items', { store: s, from, to }); }
  getLaborActuals(s: string, from: string, to: string) { return this.get<LaborActual[]>('/v1/labor/actuals', { store: s, from, to }); }
  getSchedule(s: string, weekStart: string) { return this.get<Shift[]>('/v1/labor/schedule', { store: s, weekStart }); }
  getInventory(s: string) { return this.get<any>('/v1/inventory', { store: s }); }
  getReservations(s: string, date: string) { return this.get<any>('/v1/reservations', { store: s, date }); }
  getChannelMix(s: string, from: string, to: string) { return this.get<ChannelSlice[]>('/v1/sales/channels', { store: s, from, to }); }
  getFeedback(s: string, from: string, to: string) { return this.get<Feedback[]>('/v1/feedback', { store: s, from, to }); }
  getKitchenTimings(s: string, from: string, to: string) { return this.get<KitchenTiming[]>('/v1/kitchen/timings', { store: s, from, to }); }
  async publishSchedule(): Promise<{ ok: boolean; scheduleId: string }> { throw new Error('未接：publishSchedule'); }
  async setPrepTargets(): Promise<{ ok: boolean }> { throw new Error('未接：setPrepTargets'); }
}
