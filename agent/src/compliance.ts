/**
 * Compliance 閘門 —— 否決者，不是建議者。
 *
 * 刻意「不是」LLM agent：
 *   · 工資工時規則是確定的，不需要推理，也不容許即興發揮
 *   · 錯一次是集體訴訟（漏給休息 = 一小時工資罰款 × 員工數 × 追溯期）
 *   · 標準 EPLI 保單通常「排除」工資工時賠償金 —— 這個風險買不到保險，
 *     只能用制度和不可篡改的紀錄擋。所以它必須是程式碼。
 *
 * 對應 XTrace 的 Axiom：永不被自動覆蓋。任何寫入 POS 的動作都要先過這裡。
 *
 * ⚠ 管轄地會改變結論，所以 jurisdiction 是必填參數：
 *     加州 —— 每日超 8 小時就加班、第 5 小時前休息、連續第 7 天加倍
 *     紐約 —— 週 40 小時才加班（無每日觸發）、§162 休息門檻不同、
 *             另有加州沒有的 spread of hours
 *   把加州規則套到紐約的店會給出錯誤建議 —— 這是實質錯誤，不是措辭問題。
 *
 * ⚠ 以下門檻為實作骨架。各州細則與各市最低工資每年調整，
 *   上線前必須由勞動法律師核當期數值。集中在 RULES 就是為了讓法務只審一個地方。
 */

import type { Shift, LaborActual } from './pos.js';

export type Jurisdiction = 'CA' | 'NY';

export interface JurisdictionRules {
  label: string;
  /** 每日工時超過此值觸發加班。null = 該州無每日觸發（僅週計） */
  dailyOtHours: number | null;
  /** 每日工時超過此值觸發雙倍。null = 無此規則 */
  dailyDoubleHours: number | null;
  /** 每週工時超過此值觸發加班 */
  weeklyOtHours: number;
  /** 班長超過此值必須給用餐休息 */
  mealBreakByHours: number;
  /** 連續工作天數上限 */
  consecutiveDaysLimit: number;
  /** 連續超限的後果 —— 各州不同，不要混用措辭 */
  consecutiveDayRemedy: string;
  /** 工作日跨距超過此值需額外一小時最低工資。目前只有紐約有。 */
  spreadOfHours: number | null;
}

export const RULES: Record<Jurisdiction, JurisdictionRules> = {
  CA: {
    label: 'California',
    dailyOtHours: 8, // 加州特色：每日觸發，不是每週
    dailyDoubleHours: 12,
    weeklyOtHours: 40,
    mealBreakByHours: 5, // 第 5 小時前
    consecutiveDaysLimit: 6,
    consecutiveDayRemedy: 'California requires premium pay on a 7th consecutive day',
    spreadOfHours: null,
  },
  NY: {
    label: 'New York',
    dailyOtHours: null, // 紐約沒有每日加班觸發
    dailyDoubleHours: null,
    weeklyOtHours: 40,
    mealBreakByHours: 6, // §162：超過 6 小時且跨越午間
    consecutiveDaysLimit: 6,
    consecutiveDayRemedy: 'New York §161 requires one 24-hour consecutive rest period per week (restaurants covered)',
    spreadOfHours: 10, // 跨距超 10 小時需額外一小時最低工資
  },
};

/** 由城市字串推導管轄地。判不出來回 null —— 要求呼叫端明講，不要預設。 */
export function inferJurisdiction(city: string): Jurisdiction | null {
  const c = city.toLowerCase();
  if (/\b(ny|new york|queens|brooklyn|bronx|manhattan|flushing|staten)\b/.test(c)) return 'NY';
  if (/\b(ca|california|san francisco|san jose|oakland|palo alto|mountain view|sunnyvale|los angeles|san diego|fremont|milpitas|cupertino)\b/.test(c)) return 'CA';
  return null;
}

/** 各站最低人數 —— 品質下限，不是法規，所以與管轄地無關。 */
export const MIN_STAFFING: Record<Shift['station'], number> = {
  foh: 2, boh: 2, bar: 0, dish: 1,
};

export type Severity = 'block' | 'warn';

export interface Violation {
  severity: Severity;
  code: string;
  employeeId?: string;
  message: string;
  /** 可估的金額後果，讓經理看得懂代價 */
  estimatedCost?: number;
  /** 這條是依哪個管轄地判的 */
  jurisdiction?: Jurisdiction;
}

const hours = (a: string, b: string) => (+new Date(b) - +new Date(a)) / 36e5;
const day = (iso: string) => iso.slice(0, 10);

/** 檢查一份「提議的班表」。回 block 就不准送出。 */
export function checkSchedule(shifts: Shift[], j: Jurisdiction): Violation[] {
  const R = RULES[j];
  const v: Violation[] = [];

  for (const s of shifts) {
    const h = hours(s.start, s.end);

    if (R.dailyDoubleHours !== null && h > R.dailyDoubleHours) {
      v.push({
        severity: 'block', code: 'daily_double_time', employeeId: s.employeeId, jurisdiction: j,
        message: `${h.toFixed(1)}h in one day. ${R.label} requires double time beyond ${R.dailyDoubleHours}h. Split the shift.`,
        estimatedCost: (h - R.dailyDoubleHours) * s.hourlyRate * 2,
      });
    } else if (R.dailyOtHours !== null && h > R.dailyOtHours) {
      v.push({
        severity: 'warn', code: 'daily_overtime', employeeId: s.employeeId, jurisdiction: j,
        message: `${h.toFixed(1)}h in one day. ${R.label} pays 1.5× beyond ${R.dailyOtHours}h.`,
        estimatedCost: (h - R.dailyOtHours) * s.hourlyRate * 1.5,
      });
    }

    if (h > R.mealBreakByHours) {
      v.push({
        severity: 'block', code: 'meal_break_required', employeeId: s.employeeId, jurisdiction: j,
        message:
          `${h.toFixed(1)}h shift. ${R.label} requires a scheduled meal break past ${R.mealBreakByHours}h, ` +
          `with the employee's acknowledgement on record. Penalties are recoverable retroactively and ` +
          `the burden of proof sits with the employer.`,
      });
    }
  }

  // 逐人：週工時、連續天數、跨距
  const byEmp = new Map<string, Shift[]>();
  for (const s of shifts) {
    if (!byEmp.has(s.employeeId)) byEmp.set(s.employeeId, []);
    byEmp.get(s.employeeId)!.push(s);
  }

  for (const [emp, list] of byEmp) {
    const weekly = list.reduce((sum, s) => sum + hours(s.start, s.end), 0);
    if (weekly > R.weeklyOtHours) {
      v.push({
        severity: 'warn', code: 'weekly_overtime', employeeId: emp, jurisdiction: j,
        message: `${weekly.toFixed(1)}h this week. Hours beyond ${R.weeklyOtHours} are paid at 1.5×.`,
        estimatedCost: (weekly - R.weeklyOtHours) * (list[0]?.hourlyRate ?? 0) * 1.5,
      });
    }

    const days = [...new Set(list.map((s) => day(s.start)))].sort();
    let run = 1;
    for (let i = 1; i < days.length; i++) {
      const gap = (+new Date(days[i]!) - +new Date(days[i - 1]!)) / 864e5;
      run = gap === 1 ? run + 1 : 1;
      if (run > R.consecutiveDaysLimit) {
        v.push({
          severity: 'block', code: 'consecutive_days', employeeId: emp, jurisdiction: j,
          message: `${run} consecutive days worked. ${R.consecutiveDayRemedy}. Schedule a rest day.`,
        });
        break;
      }
    }

    if (R.spreadOfHours !== null) {
      const perDay = new Map<string, Shift[]>();
      for (const s of list) {
        const d = day(s.start);
        if (!perDay.has(d)) perDay.set(d, []);
        perDay.get(d)!.push(s);
      }
      for (const [d, ss] of perDay) {
        const first = Math.min(...ss.map((s) => +new Date(s.start)));
        const last = Math.max(...ss.map((s) => +new Date(s.end)));
        const spread = (last - first) / 36e5;
        if (spread > R.spreadOfHours) {
          v.push({
            severity: 'warn', code: 'spread_of_hours', employeeId: emp, jurisdiction: j,
            message:
              `${d}: workday spread of ${spread.toFixed(1)}h exceeds ${R.spreadOfHours}h. ` +
              `${R.label} owes one extra hour at minimum wage (spread of hours pay).`,
          });
        }
      }
    }
  }

  // 各站最低人數
  const perStation = new Map<Shift['station'], number>();
  for (const s of shifts) perStation.set(s.station, (perStation.get(s.station) ?? 0) + 1);
  for (const [station, min] of Object.entries(MIN_STAFFING) as Array<[Shift['station'], number]>) {
    const n = perStation.get(station) ?? 0;
    if (min > 0 && n < min) {
      v.push({
        severity: 'block', code: 'min_staffing',
        message: `${station} scheduled with ${n}, below the floor of ${min}. Service quality and safety cannot be assured.`,
      });
    }
  }

  return v;
}

/**
 * 檢查「已發生」的工時 —— 訴訟曝險的體檢。
 * 漏給休息一旦發生就無法補救，只能記錄並支付罰款，所以要每日跑。
 */
export function auditActuals(actuals: LaborActual[], j: Jurisdiction): Violation[] {
  const R = RULES[j];
  return actuals.flatMap((a) => {
    const h = hours(a.clockIn, a.clockOut);
    const out: Violation[] = [];

    if (h > R.mealBreakByHours) {
      if (a.mealBreakTaken === null) {
        // 平台沒有這個欄位 → 無法驗證。這是整合缺口，不是違規事實。
        out.push({
          severity: 'warn', code: 'meal_break_unverifiable', employeeId: a.employeeId, jurisdiction: j,
          message:
            `${h.toFixed(1)}h worked, but the platform exposes no meal-break record, so there is no way ` +
            `to evidence a break was given. If challenged, the burden of proof sits with the employer — ` +
            `the missing field is itself the exposure. Ask the platform to add it.`,
        });
      } else if (a.mealBreakTaken === false) {
        out.push({
          severity: 'block', code: 'meal_break_missed', employeeId: a.employeeId, jurisdiction: j,
          message:
            `${h.toFixed(1)}h worked with no meal break recorded. Premium pay is owed, and this record is ` +
            `direct evidence in a wage-and-hour class action.`,
          estimatedCost: a.hourlyRate,
        });
      }
    }

    if (R.dailyOtHours !== null && h > R.dailyOtHours) {
      out.push({
        severity: 'warn', code: 'overtime_incurred', employeeId: a.employeeId, jurisdiction: j,
        message: `${(h - R.dailyOtHours).toFixed(1)}h of overtime already incurred (${R.label} daily threshold).`,
        estimatedCost: (h - R.dailyOtHours) * a.hourlyRate * 1.5,
      });
    }

    return out;
  });
}

export const isBlocked = (v: Violation[]) => v.some((x) => x.severity === 'block');

export function summarize(v: Violation[], j?: Jurisdiction) {
  const blocks = v.filter((x) => x.severity === 'block');
  const warns = v.filter((x) => x.severity === 'warn');
  const cost = v.reduce((s, x) => s + (x.estimatedCost ?? 0), 0);
  return {
    blocked: blocks.length > 0,
    blockCount: blocks.length,
    warnCount: warns.length,
    estimatedCost: Math.round(cost * 100) / 100,
    ...(j ? { jurisdiction: j, jurisdictionLabel: RULES[j].label } : {}),
    violations: v,
  };
}
