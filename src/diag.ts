/**
 * 診斷：為什麼 agentic pass 只產出 fact，沒產出 lesson / procedure？
 *
 * 假設：directive 是「符號錨定」的 —— trigger 打的是 symbol tripwire，
 * 所以 ingest 的內容裡必須出現與未來 tool call 同名的識別符，否則無從匹配。
 *
 * 三個實驗：
 *   A. 用 entities 明確指定符號去 trigger（繞過從 action 抽取符號）
 *   B. 冷路徑 recall —— 確認那 4 筆 fact 至少撈得回來
 *   C. 把決策記成「工具呼叫軌跡」形狀再 ingest，然後重新 trigger
 */
import { MemoryClient } from '@xtraceai/memory';
import { AGENT, APP, storeNamespace } from './scope.js';

const client = new MemoryClient({ apiKey: process.env.XTRACE_API_KEY! });
const STORE = 'demo-sv-001';
const NS = storeNamespace(STORE);
const GROUP = process.env.STORE_GROUP_ID ?? '';  // 從 .env 提供 —— group id 是存取邊界，不入版控
const USER = 'mgr-alice';
const TOOL = 'schedule_front_of_house';

const show = (label: string, rows: any[]) => {
  console.log(`  ${rows.length ? '✔' : '✘'} ${label}：${rows.length} 筆`);
  for (const r of rows) console.log(`      · [${r.type}] ${String(r.text ?? '').slice(0, 120)}`);
};

// ── A. entities 明確指定符號 ──────────────────────────────────
console.log('\n[A] trigger with explicit entities');
for (const mode of ['retrieve', 'compose'] as const) {
  const r = await client.memories.trigger({
    entities: [TOOL, 'front_of_house_staffing', '前場排班'],
    namespace: NS,
    task: '決定本週五 19:00 前場排班人數',
    mode,
    user_id: USER,
    group_ids: [GROUP],
    agent_id: AGENT.LABOR,
  });
  show(`mode=${mode}`, r.data ?? []);
}

// ── B. 冷路徑：那 4 筆 fact 撈得回來嗎 ────────────────────────
console.log('\n[B] cold recall (pools union)');
const recalled = await client.memories.recall({
  query: '週五晚上前場要排幾個人？有什麼要注意的？',
  pools: [{ user_id: USER }, { group_ids: [GROUP] }],
  mode: 'compose',
});
console.log(`  prompt 長度 = ${recalled.prompt?.length ?? 0}`);
if (recalled.prompt) console.log('  ──\n' + recalled.prompt.split('\n').slice(0, 14).join('\n'));

// ── C. 記成工具呼叫軌跡的形狀，再 trigger ─────────────────────
console.log('\n[C] re-ingest as a tool-call trace, then trigger');
const job = await client.memories.ingest(
  {
    messages: [
      {
        role: 'user',
        content: `Task: decide Friday 19:00 front-of-house staffing for store ${STORE}.`,
      },
      {
        role: 'assistant',
        content:
          `Calling tool \`${TOOL}\` with {store: "${STORE}", weekday: "friday", hour: 19}.\n` +
          `Tool returned recommendation: 4 staff.`,
      },
      {
        role: 'user',
        content:
          `That recommendation was wrong — I used 5. Lesson for next time: when calling \`${TOOL}\` ` +
          `for a Friday evening slot at this store, add one extra staff beyond the model output. ` +
          `Reason: Nvidia campus outbound traffic congests until 20:30, so guests arrive late and all ` +
          `at once — the model assumes an even arrival distribution but the real pattern is a ` +
          `compressed peak. Procedure: always apply the +1 Friday-evening peak-compression adjustment ` +
          `before publishing the schedule.`,
      },
      {
        role: 'assistant',
        content: `Recorded as a procedure for \`${TOOL}\` on Friday evening slots at store ${STORE}.`,
      },
    ],
    user_id: USER,
    conv_id: `diag-${STORE}-tooltrace-1`,
    agent_id: AGENT.LABOR,
    app_id: APP.POS,
    namespace: NS,
    group_ids: [GROUP],
    agentic: true,
  },
  { wait: true },
);
const done = job.status === 'succeeded' ? job : await client.memories.jobs.pollUntilDone(job.id);
console.log(`  ingest status=${done.status}`);
const created = done.result?.memories_created ?? [];
console.log(`  建立 ${created.length} 筆：`);
for (const m of created) console.log(`      · [${m.type}] ${String(m.text ?? '').slice(0, 110)}`);

const after = await client.memories.trigger({
  action: { tool: TOOL, args: { store: STORE, weekday: 'friday', hour: 19 } },
  namespace: NS,
  task: 'decide Friday 19:00 front-of-house staffing',
  mode: 'compose',
  user_id: USER,
  group_ids: [GROUP],
  agent_id: AGENT.LABOR,
});
show('trigger on action after tool-trace ingest', after.data ?? []);
if (after.context) console.log('\n  composed context:\n' + after.context.slice(0, 700));
