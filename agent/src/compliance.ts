/**
 * Compliance 閘門 —— 否決者，不是建議者。
 *
 * 刻意「不是」LLM agent：
 *   · 加州工資工時規則是確定的，不需要推理，也不容許即興發揮
 *   · 錯一次是集體訴訟（漏給休息 = 一小時工資罰款 × 員工數 × 追溯期）
 *   · 標準 EPLI 保單通常「排除」工資工時賠償金 —— 這個風險買不到保險，
 *     只能用制度和不可篡改的紀錄擋。所以它必須是程式碼。
 *
 * 對應 XTrace 的 Axiom：永不被自動覆蓋。任何寫入 POS 的動作都要先過這裡。
 *
 * ⚠ 各市最低工資與細則每年一月調整，上線前需由勞動法律師核當期數值。
 *   這裡的門檻集中在 RULES，就是為了讓法務只需要審一個地方。
 */

import type { Shift, LaborActual } from './pos.js';

export const RULES = {
  /** 加州：每日超 8 小時觸發加班（不是每週 40 小時） */
  dailyOtHours: 8,
  /** 超 12 小時雙倍 */
  dailyDoubleHours: 12,
  /** 第 5 小時前必須給 30 分鐘無薪用餐休息 */
  mealBreakByHours: 5,
  /** 連續第 7 天工作加倍 */
  consecutiveDaysLimit: 6,
  /** 各站最低人數（低於此不接受，屬品質下限而非法規） */
  minStaffing: { foh: 2, boh: 2, bar: 0, dish: 1 } as Record<Shift['station'], number>,
} as const;

export type Severity = 'block' | 'warn';

export interface Violation {
  severity: Severity;
  code: string;
  employeeId?: string;
  message: string;
  /** 可估的金額後果，讓經理看得懂代價 */
  estimatedCost?: number;
}

const hours = (a: string, b: string) => (+new Date(b) - +new Date(a)) / 36e5;
const day = (iso: string) => iso.slice(0, 10);

/**
 * 檢查一份「提議的班表」。回 block 就不准寫入 POS。
 */
export function checkSchedule(shifts: Shift[]): Violation[] {
  const v: Violation[] = [];

  // 逐班：單日工時
  for (const s of shifts) {
    const h = hours(s.start, s.end);

    if (h > RULES.dailyDoubleHours) {
      v.push({
        severity: 'block',
        code: 'daily_double_time',
        employeeId: s.employeeId,
        message: `單日 ${h.toFixed(1)} 小時，超過 ${RULES.dailyDoubleHours} 小時需付雙倍工資。請拆班。`,
        estimatedCost: (h - RULES.dailyDoubleHours) * s.hourlyRate * 2,
      });
    } else if (h > RULES.dailyOtHours) {
      v.push({
        severity: 'warn',
        code: 'daily_overtime',
        employeeId: s.employeeId,
        message: `單日 ${h.toFixed(1)} 小時，超過 8 小時部分需 1.5 倍工資。`,
        estimatedCost: (h - RULES.dailyOtHours) * s.hourlyRate * 1.5,
      });
    }

    if (h > RULES.mealBreakByHours) {
      v.push({
        severity: 'block',
        code: 'meal_break_required',
        employeeId: s.employeeId,
        message:
          `班長 ${h.toFixed(1)} 小時，必須在第 ${RULES.mealBreakByHours} 小時前排定 30 分鐘用餐休息，` +
          `且要留下員工確認紀錄。漏給一次 = 一小時工資的罰款，且可追溯。`,
      });
    }
  }

  // 逐人：連續工作天數
  const byEmp = new Map<string, Set<string>>();
  for (const s of shifts) {
    if (!byEmp.has(s.employeeId)) byEmp.set(s.employeeId, new Set());
    byEmp.get(s.employeeId)!.add(day(s.start));
  }
  for (const [emp, days] of byEmp) {
    const sorted = [...days].sort();
    let run = 1;
    for (let i = 1; i < sorted.length; i++) {
      const gap = (+new Date(sorted[i]!) - +new Date(sorted[i - 1]!)) / 864e5;
      run = gap === 1 ? run + 1 : 1;
      if (run > RULES.consecutiveDaysLimit) {
        v.push({
          severity: 'block',
          code: 'seventh_consecutive_day',
          employeeId: emp,
          message: `連續第 ${run} 天工作，加州規定需加倍計薪。請安排休假日。`,
        });
        break;
      }
    }
  }

  // 各站最低人數
  const perStation = new Map<Shift['station'], number>();
  for (const s of shifts) perStation.set(s.station, (perStation.get(s.station) ?? 0) + 1);
  for (const [station, min] of Object.entries(RULES.minStaffing) as Array<[Shift['station'], number]>) {
    const n = perStation.get(station) ?? 0;
    if (min > 0 && n < min) {
      v.push({
        severity: 'block',
        code: 'min_staffing',
        message: `${station} 只排了 ${n} 人，低於下限 ${min} 人。出餐品質與安全無法保證。`,
      });
    }
  }

  return v;
}

/**
 * 檢查「已發生」的工時 —— 這是訴訟曝險的體檢。
 * 漏給休息一旦發生就無法補救，只能記錄並支付罰款，所以要每日跑、每日提醒。
 */
export function auditActuals(actuals: LaborActual[]): Violation[] {
    return actuals.flatMap((a) => {
    const h = hours(a.clockIn, a.clockOut);
    const out: Violation[] = [];
    if (h > RULES.mealBreakByHours && a.mealBreakTaken === null) {
      // 平台沒有這個欄位 → 無法驗證。這是整合缺口，不是違規事實。
      out.push({
        severity: 'warn',
        code: 'meal_break_unverifiable',
        employeeId: a.employeeId,
        message:
          `已工作 ${h.toFixed(1)} 小時，但平台未提供用餐休息紀錄欄位，無法證明有給休息。` +
          `一旦被告，舉證責任在雇主 —— 這個欄位缺失本身就是風險。建議要求平台補上。`,
      });
    } else if (h > RULES.mealBreakByHours && a.mealBreakTaken === false) {
      out.push({
        severity: 'block',
        code: 'meal_break_missed',
        employeeId: a.employeeId,
        message:
          `已工作 ${h.toFixed(1)} 小時但無用餐休息紀錄。` +
          `需支付一小時工資的休息罰款（premium pay），且此筆是集體訴訟的直接證據。`,
        estimatedCost: a.hourlyRate,
      });
    }
    if (h > RULES.dailyOtHours) {
      out.push({
        severity: 'warn',
        code: 'overtime_incurred',
        employeeId: a.employeeId,
        message: `已產生 ${(h - RULES.dailyOtHours).toFixed(1)} 小時加班。`,
        estimatedCost: (h - RULES.dailyOtHours) * a.hourlyRate * 1.5,
      });
    }
    return out;
  });
}

export const isBlocked = (v: Violation[]) => v.some((x) => x.severity === 'block');

export function summarize(v: Violation[]) {
  const blocks = v.filter((x) => x.severity === 'block');
  const warns = v.filter((x) => x.severity === 'warn');
  const cost = v.reduce((s, x) => s + (x.estimatedCost ?? 0), 0);
  return {
    blocked: blocks.length > 0,
    blockCount: blocks.length,
    warnCount: warns.length,
    estimatedCost: Math.round(cost * 100) / 100,
    violations: v,
  };
}
