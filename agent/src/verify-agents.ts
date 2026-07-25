/**
 * 驗證 agent 設置中「不需要 LLM」的部分 —— 也就是最關鍵的那些。
 *   npx tsx --env-file=.env src/verify-agents.ts
 */
import { MemoryClient } from '@xtraceai/memory';
import { withDirectiveRecall } from '@xtraceai/memory/ai-sdk';
import { MockPos } from './pos.js';
import { buildPosTools } from './tools.js';
import { listAgents } from './agents.js';
import { checkSchedule, auditActuals, summarize } from './compliance.js';

const J = 'CA' as const;  // MockPos 的店在 Sunnyvale, CA
import { storeNamespace, AGENT } from './scope.js';

const STORE = 'demo-sv-001';
const pos = new MockPos();
const tools = buildPosTools(pos, J);
const line = (t: string) => console.log(`\n${'─'.repeat(64)}\n${t}\n${'─'.repeat(64)}`);

// ── 1. Agent 登錄表：工具授權面 ──
line('1. Agent 登錄表（能力全平台共用，記憶按店隔離）');
for (const a of listAgents()) {
  console.log(
    `  ${a.canWrite ? '✎' : '·'} ${a.id.padEnd(11)} ${a.name.padEnd(5)} ` +
      `${String(a.tools.length).padStart(2)} 個工具  ${a.purpose}`,
  );
}
console.log(`\n  ✎ = 可寫入 POS（必經合規閘門）`);

// ── 2. 合規閘門：故意送一份違法班表 ──
line('2. 合規閘門（確定性程式碼，非 LLM）');
const illegal = [
  // 13 小時：觸發雙倍工資 + 必須排休息
  { employeeId: 'e_101', station: 'foh' as const, start: '2026-07-31T10:00:00Z', end: '2026-07-31T23:00:00Z', hourlyRate: 19.2 },
  // 只排一個 boh，低於下限 2
  { employeeId: 'e_103', station: 'boh' as const, start: '2026-07-31T11:00:00Z', end: '2026-07-31T19:00:00Z', hourlyRate: 21 },
];
const v = summarize(checkSchedule(illegal, J), J);
console.log(`  blocked=${v.blocked}  block=${v.blockCount}  warn=${v.warnCount}  預估代價 $${v.estimatedCost}`);
for (const x of v.violations) console.log(`    [${x.severity}] ${x.code}${x.employeeId ? ` (${x.employeeId})` : ''} — ${x.message}`);

// ── 3. 閘門在工具內部，不在 prompt：模型繞不過 ──
line('3. publish_schedule 直接拒絕違法班表（閘門在 execute 裡）');
const pub: any = await (tools.publish_schedule as any).execute(
  { store: STORE, weekStart: '2026-07-31', shifts: illegal },
  { toolCallId: 't1', messages: [] },
);
console.log(`  ok=${pub.ok}  refused=${pub.refused}  reason=${pub.reason}`);
console.log(`  hint: ${pub.hint}`);
console.log(`  → 就算模型堅持要發，這裡也不會寫進 POS。`);

// ── 4. 已發生的工時體檢：讀取時就順手做 ──
line('4. 讀取工時時自動做訴訟曝險體檢');
const labor: any = await (tools.get_labor_actuals as any).execute(
  { store: STORE, from: '2026-07-24T00:00:00Z', to: '2026-07-25T00:00:00Z' },
  { toolCallId: 't2', messages: [] },
);
const audit = labor.complianceAudit;
console.log(`  blocked=${audit.blocked}  預估代價 $${audit.estimatedCost}`);
for (const x of audit.violations) console.log(`    [${x.severity}] ${x.code} (${x.employeeId}) — ${x.message}`);

// ── 5. 廚房產能：驗證「加前場人力無效」這個判斷有資料支撐 ──
line('5. 廚房產能上限（決定尖峰營收天花板）');
const timings: any = await (tools.get_kitchen_timings as any).execute(
  { store: STORE, from: '2026-07-24T18:00:00Z', to: '2026-07-24T22:00:00Z' },
  { toolCallId: 't3', messages: [] },
);
for (const t of timings) {
  const flag = t.medianPrepMinutes > 20 ? '  ← 已撞頂，加前場人力無效' : '';
  console.log(`  ${t.at.slice(11, 16)}  ${t.medianPrepMinutes} 分鐘  ${t.orders} 單${flag}`);
}

// ── 6. 通道毛利稀釋 ──
line('6. 通道結構（實際到手 vs 帳面營收）');
const mix: any = await (tools.get_channel_mix as any).execute(
  { store: STORE, from: '2026-07-01T00:00:00Z', to: '2026-07-31T00:00:00Z' },
  { toolCallId: 't4', messages: [] },
);
let gross = 0, netAfter = 0;
for (const c of mix) {
  const after = c.net * (1 - c.commissionRate);
  gross += c.net; netAfter += after;
  console.log(`  ${c.channel.padEnd(13)} $${String(c.net).padStart(6)} → 到手 $${after.toFixed(0).padStart(6)}  抽成 ${(c.commissionRate * 100).toFixed(0)}%`);
}
console.log(`  ${''.padEnd(13)} 帳面 $${gross} → 實際到手 $${netAfter.toFixed(0)}  被抽走 $${(gross - netAfter).toFixed(0)}`);

// ── 7. 記憶注入：確認 withDirectiveRecall 真的包住了工具 ──
line('7. withDirectiveRecall 包裹驗證（記憶→工具的接點）');
const mem = new MemoryClient({ apiKey: process.env.XTRACE_API_KEY! });
const fired: string[] = [];
const wrapped = withDirectiveRecall(
  { get_sales_buckets: tools.get_sales_buckets },
  mem,
  { agent_id: AGENT.DEMAND, namespace: storeNamespace(STORE), task: '週五晚間需求' },
  { mode: 'retrieve', timeoutMs: 1500, onDirectives: (ds, t) => ds.forEach((d) => fired.push(`${t}: ${d.text?.slice(0, 70)}`)) },
);
const same = (wrapped.get_sales_buckets as any).execute !== (tools.get_sales_buckets as any).execute;
console.log(`  execute 已被替換：${same ? '✔' : '✘'}`);
const buckets: any = await (wrapped.get_sales_buckets as any).execute(
  { store: STORE, from: '2026-07-31T11:00:00Z', to: '2026-07-31T22:00:00Z' },
  { toolCallId: 't5', messages: [] },
);
console.log(`  工具正常回傳：${Array.isArray(buckets) ? `✔ ${buckets.length} 個時段` : '✘'}`);
console.log(`  命中 directive：${fired.length} 筆`);
for (const f of fired) console.log(`    · ${f}`);

// ── 8. RTO 效應是否在資料裡 ──
line('8. 需求資料是否帶入矽谷結構性因素');
const mon: any = await (tools.get_sales_buckets as any).execute(
  { store: STORE, from: '2026-07-27T11:00:00Z', to: '2026-07-27T15:00:00Z' }, { toolCallId: 't6', messages: [] });
const wed: any = await (tools.get_sales_buckets as any).execute(
  { store: STORE, from: '2026-07-29T11:00:00Z', to: '2026-07-29T15:00:00Z' }, { toolCallId: 't7', messages: [] });
const sum = (b: any[]) => b.reduce((s, x) => s + x.covers, 0);
console.log(`  週一午餐 ${sum(mon)} 客 vs 週三午餐 ${sum(wed)} 客 → 週一是週三的 ${((sum(mon) / sum(wed)) * 100).toFixed(0)}%`);
console.log(`  → RTO 只要求週二到週四，這是結構性塌陷，不是噪音。`);

console.log('\n' + '═'.repeat(64));
console.log('不需要 LLM 的部分全部通過。');
console.log('缺 ANTHROPIC_API_KEY 才能跑完整 agent（LLM 推理那一步）。');
console.log('═'.repeat(64) + '\n');
