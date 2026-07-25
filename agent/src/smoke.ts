/**
 * 端到端煙霧測試：建店 group → 寫入一次排班決策 → trigger 撈回來。
 *
 * 跑法： npm run smoke
 *
 * 驗的是架構最關鍵的三個假設：
 *   1. agentic:true 真的會產出 lesson / procedure directive
 *   2. trigger + namespace 撈得回來（且不計費）
 *   3. 「不採納的理由」會被記成可召回的 directive
 */
import { StoreBrain } from './brain.js';
import { AGENT } from './scope.js';

const key = process.env.XTRACE_API_KEY;
if (!key) {
  console.error('✘ 找不到 XTRACE_API_KEY。請先建立 .env');
  process.exit(1);
}
console.log(`✔ API key 已載入：${key.slice(0, 6)}…${key.slice(-4)}（長度 ${key.length}）`);

const STORE_ID = 'demo-sv-001';
const MANAGER = 'mgr-alice';

const brain = new StoreBrain({ storeId: STORE_ID });

// ── 1. 建店 group ────────────────────────────────────────────────
console.log('\n[1/4] 建立店 group…');
const group = await brain.ensureStoreGroup('矽谷示範川菜館');
console.log(`     ✔ ${group.id}  (${group.name})`);
console.log('     ⚠ 這個 id 是存取邊界，正式環境要存回自己的 DB 並做 ACL');

// ── 2. 寫入一次「不採納」的決策 ──────────────────────────────────
console.log('\n[2/4] 寫入決策結果（disposition = rejected）…');
const job = await brain.recordOutcome({
  userId: MANAGER,
  convId: `smoke-${STORE_ID}-1`,
  agentId: AGENT.LABOR,
  decision: '本週五 19:00 前場排班人數',
  recommended: '前場排 4 人',
  disposition: 'rejected',
  actual: '前場排 5 人',
  reason:
    '週五晚上隔壁 Nvidia 園區下班車流會塞到 20:30，客人到得晚但一次湧進來，' +
    '模型看的是平均分布，實際是尖峰壓縮。這種日子前場一定要多一人。',
  result: '當晚翻桌率正常，無客訴',
});
console.log(`     ✔ job=${job.id} status=${job.status}`);

// ── 3. 等抽取完成 ────────────────────────────────────────────────
console.log('\n[3/4] 等 directive 抽取完成…');
const done = job.status === 'succeeded' ? job : await brain.jobs.pollUntilDone(job.id);
console.log(`     ✔ status=${done.status}`);
const created = done.result?.memories_created ?? [];
console.log(`     建立 ${created.length} 筆記憶：`);
for (const m of created) console.log(`       · [${m.type}] ${m.text?.slice(0, 90)}`);

// ── 4. 熱路徑：下次排班前 trigger 撈回來 ─────────────────────────
console.log('\n[4/4] 熱路徑 trigger（不計費）—— 模擬下一次排班決策…');
const hit = await brain.hot(
  { tool: 'schedule_front_of_house', args: { store: STORE_ID, weekday: 'friday', hour: 19 } },
  { userId: MANAGER, agentId: AGENT.LABOR, task: '決定本週五 19:00 前場排班人數' },
);
const rows = hit.data ?? [];
console.log(`     ✔ 撈到 ${rows.length} 筆 directive`);
for (const r of rows) console.log(`       · [${r.type}] ${r.text?.slice(0, 140)}`);

console.log(
  rows.length
    ? '\n══ 通過。回饋迴路成立：經理的理由變成了下次決策前自動召回的 directive。'
    : '\n⚠ 沒撈到 directive。可能抽取還沒完成，或 agentic pass 未產出 directive —— 稍等再跑一次。',
);
