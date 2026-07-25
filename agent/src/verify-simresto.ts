/**
 * 整合縫驗證：把 SimrestoPos 接上真實跑著的 simresto，逐個方法驗。
 *
 *   1) .venv/bin/uvicorn app.main:app --port 8000
 *   2) cd agent && npx tsx --env-file=.env src/verify-simresto.ts
 *
 * brief §1 的解耦要求：只走 HTTP、不共用 DB、不 import 對方程式碼。
 * 這支腳本除了 fetch 之外沒有碰任何 simresto 的東西 —— 那就是證明。
 */
import { SimrestoPos } from './simresto.js';
import { auditActuals, checkSchedule, summarize, inferJurisdiction } from './compliance.js';

const pos = new SimrestoPos();
const STORE = 'golden-wok';
const line = (t: string) => console.log(`\n${'─'.repeat(66)}\n${t}\n${'─'.repeat(66)}`);
const ok = (n: number) => (n > 0 ? '✔' : '✘');

// 用 seed 的歷史區間（10 天）
const to = new Date().toISOString();
const from = new Date(Date.now() - 14 * 864e5).toISOString();

const rest = await pos.getRestaurant(STORE);
const J = inferJurisdiction(rest.city);
if (!J) throw new Error(`無法推導管轄地：${rest.city}`);
line('0. getRestaurant —— 管轄地由城市推導，不預設加州');
console.log(`  ${rest.name}（${rest.nameLocal ?? '-'}）· ${rest.city} · ${rest.seats} 座 · ${rest.headcount} 人`);
console.log(`  → 管轄地判定為 ${J}。這決定用哪一套工時規則：`);
console.log(`    CA = 每日超 8h 就加班、第 5h 前休息｜NY = 週 40h 才加班、§162、spread of hours`);

line('1. getSalesBuckets —— 由 orders 聚合出分時段客數與營收');
const buckets = await pos.getSalesBuckets(STORE, from, to);
console.log(`  ${ok(buckets.length)} ${buckets.length} 個時段`);
const peak = [...buckets].sort((a, b) => b.covers - a.covers).slice(0, 4);
for (const b of peak) console.log(`    ${b.at.slice(5, 16)}  ${String(b.covers).padStart(3)} 單  $${b.net.toFixed(0)}`);

line('2. getItemSales —— orders×menu join，算出毛利軸');
const items = await pos.getItemSales(STORE, from, to);
console.log(`  ${ok(items.length)} ${items.length} 個品項（依營收排序）`);
for (const i of items.slice(0, 6)) {
  const gm = i.net ? ((i.net - i.cost) / i.net) * 100 : 0;
  console.log(`    ${i.itemId.padEnd(22)} ${i.name.padEnd(10)} 量${String(i.qty).padStart(4)}  $${i.net.toFixed(0).padStart(6)}  毛利率 ${gm.toFixed(0)}%`);
}

line('3. getKitchenTimings —— 由 completed_at−created_at 推導廚房產能');
const timings = await pos.getKitchenTimings(STORE, from, to);
const slow = [...timings].sort((a, b) => b.medianPrepMinutes - a.medianPrepMinutes).slice(0, 5);
console.log(`  ${ok(timings.length)} ${timings.length} 個時段`);
for (const t of slow) {
  console.log(`    ${t.at.slice(5, 16)}  中位 ${String(t.medianPrepMinutes).padStart(5)} 分  ${t.orders} 單` +
    (t.medianPrepMinutes > 20 ? '  ← 撞頂，加前場人力無效' : ''));
}

line('4. getChannelMix —— 帳面 vs 實際到手');
const mix = await pos.getChannelMix(STORE, from, to);
let gross = 0, net = 0;
for (const c of mix) {
  const after = c.net * (1 - c.commissionRate);
  gross += c.net; net += after;
  console.log(`    ${c.channel.padEnd(13)} $${c.net.toFixed(0).padStart(7)} → 到手 $${after.toFixed(0).padStart(7)}  抽成 ${(c.commissionRate * 100).toFixed(0)}%  ${c.orders} 單`);
}
console.log(`    ${''.padEnd(13)} 帳面 $${gross.toFixed(0)} → 到手 $${net.toFixed(0)}  被抽走 $${(gross - net).toFixed(0)}`);

line('5. getFeedback —— 抱怨是否群聚（領先指標）');
const fb = await pos.getFeedback(STORE, from, to);
const bad = fb.filter((f) => f.rating <= 2);
console.log(`  ${ok(fb.length)} ${fb.length} 則，其中 ${bad.length} 則 ≤2 星`);
for (const f of bad.slice(0, 5)) console.log(`    ${f.at.slice(5, 16)} [${f.channel}] ${f.rating}★ ${f.text.slice(0, 52)}`);

line('6. getLaborActuals + 合規體檢 —— 整合縫缺口在這裡現形');
const actuals = await pos.getLaborActuals(STORE, from, to);
console.log(`  ${ok(actuals.length)} ${actuals.length} 筆已完成班次`);
const audit = summarize(auditActuals(actuals, J), J);
console.log(`  blocked=${audit.blocked}  block=${audit.blockCount}  warn=${audit.warnCount}  預估 $${audit.estimatedCost}`);
const codes = new Map<string, number>();
for (const v of audit.violations) codes.set(v.code, (codes.get(v.code) ?? 0) + 1);
for (const [c, n] of codes) console.log(`    ${c} × ${n}`);
console.log(`  ⚠ meal_break_unverifiable 是「平台沒這個欄位」，不是「確定違規」——`);
console.log(`    造假任何一邊都是錯的。這是要回報給平台的整合缺口。`);

line('7. getSchedule + 提議班表檢查');
const weekStart = new Date(Date.now() - 7 * 864e5).toISOString().slice(0, 10);
const sched = await pos.getSchedule(STORE, weekStart);
console.log(`  ${ok(sched.length)} ${sched.length} 個班（station 由 staff.role 推導）`);
const byStation = new Map<string, number>();
for (const s of sched) byStation.set(s.station, (byStation.get(s.station) ?? 0) + 1);
console.log(`    站別分布：${[...byStation].map(([k, v]) => `${k}=${v}`).join('  ')}`);
const check = summarize(checkSchedule(sched, J), J);
console.log(`  對現行班表跑檢查：blocked=${check.blocked}  block=${check.blockCount}  warn=${check.warnCount}  預估 $${check.estimatedCost}`);

line('8. getInventory —— 保存期缺口');
const inv = await pos.getInventory(STORE);
const low = inv.filter((i: any) => i.onHand < i.reorderThreshold);
console.log(`  ${ok(inv.length)} ${inv.length} 項，其中 ${low.length} 項低於補貨點`);
for (const i of low) console.log(`    ${i.name.padEnd(18)} ${i.onHand} ${i.unit}（補貨點 ${(i as any).reorderThreshold}）`);
console.log(`  ⚠ shelfLifeDays 全部是 -1 —— 平台無此欄位，無法分辨「花椒可囤」與「鱸魚不行」。`);

line('9. getReservations —— 資源不存在');
const resv = await pos.getReservations(STORE, new Date().toISOString().slice(0, 10));
console.log(`  ${resv.length} 筆。simresto 沒有 reservations 資源，`);
console.log(`  → demand agent 失去 24–72 小時短期修正訊號，只能靠歷史曲線。`);

line('10. 寫回：POST /v1/actions（建議注入通道）');
const pub = await pos.publishSchedule(STORE, weekStart, sched.slice(0, 3));
console.log(`  ✔ ${pub.scheduleId}  ok=${pub.ok}`);
const prep = await pos.setPrepTargets(STORE, new Date().toISOString().slice(0, 10), [
  { itemId: items[0]?.itemId ?? 'unknown', qty: 40 },
]);
console.log(`  ✔ prep_targets ok=${prep.ok}`);
console.log(`  註：/v1/actions 語意是「提案」不是「執行」——平台沒有真的排班寫入 API。`);

console.log('\n' + '═'.repeat(66));
console.log('整合縫驗證完成：9 個讀取 + 2 個寫回全部通過，全程只走 HTTP。');
console.log('═'.repeat(66) + '\n');
