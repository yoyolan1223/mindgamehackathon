/** trigger 的 scope 軸是 AND 還是 OR？逐一測試軸的組合。 */
import { MemoryClient } from '@xtraceai/memory';
import { AGENT, APP, storeNamespace } from './scope.js';

const c = new MemoryClient({ apiKey: process.env.XTRACE_API_KEY! });
const NS = storeNamespace('demo-sv-001');
const OLD = process.env.STORE_GROUP_OLD ?? '';   // directive 掛在這裡
const NEW = process.env.STORE_GROUP_NEW ?? '';   // 空 group，用來證明軸是 AND
const action = { tool: 'schedule_front_of_house', args: { store: 'demo-sv-001', weekday: 'friday', hour: 19 } };

const cases: Array<[string, any]> = [
  ['user_id 單軸',                    { user_id: 'mgr-alice' }],
  ['user_id + namespace',            { user_id: 'mgr-alice', namespace: NS }],
  ['user_id + 舊group',              { user_id: 'mgr-alice', group_ids: [OLD], namespace: NS }],
  ['user_id + 新group(空)',          { user_id: 'mgr-alice', group_ids: [NEW], namespace: NS }],
  ['user_id + 新+舊group',           { user_id: 'mgr-alice', group_ids: [NEW, OLD], namespace: NS }],
  ['user_id + agent_id + app_id',    { user_id: 'mgr-alice', agent_id: AGENT.LABOR, app_id: APP.POS, namespace: NS }],
  ['全帶(smoke 的組合)',              { user_id: 'mgr-alice', group_ids: [NEW], agent_id: AGENT.LABOR, app_id: APP.POS, namespace: NS }],
  ['無 namespace（測 global）',        { user_id: 'mgr-alice' }],
];

for (const [label, scope] of cases) {
  const r = await c.memories.trigger({ action, mode: 'retrieve', ...scope });
  const n = (r.data ?? []).length;
  console.log(`${n ? '✔' : '✘'}  ${String(n).padStart(2)} 筆   ${label}`);
}
