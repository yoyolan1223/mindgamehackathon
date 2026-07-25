/**
 * 本機伺服器。API key 只存在這個 process，不會進瀏覽器。
 *
 *   npm run dev   →   http://localhost:5178
 */
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { StoreBrain } from './brain.js';
import { DECISIONS, byKey } from './decisions.js';
import { buildTrace, renderForRole } from './trace.js';
import { AGENT } from './scope.js';

const PORT = 5178;
const STORE_ID = 'demo-sv-001';
const STATE = new URL('../.store.json', import.meta.url).pathname;

if (!process.env.XTRACE_API_KEY) {
  console.error('✘ 缺少 XTRACE_API_KEY');
  process.exit(1);
}

// group id 要持久化 —— 每次重啟都新建會讓既有 directive 對不上
let state: { storeGroupId?: string } = existsSync(STATE)
  ? JSON.parse(await readFile(STATE, 'utf8'))
  : {};

const brain = new StoreBrain({ storeId: STORE_ID, storeGroupId: state.storeGroupId });
if (!state.storeGroupId) {
  const g = await brain.ensureStoreGroup('矽谷示範川菜館');
  state.storeGroupId = g.id;
  await writeFile(STATE, JSON.stringify(state, null, 2));
  console.log(`✔ 建立店 group ${g.id}`);
} else {
  console.log(`✔ 沿用店 group ${state.storeGroupId}`);
}

const json = (res: any, code: number, body: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
};

const readBody = (req: any) =>
  new Promise<any>((resolve, reject) => {
    let raw = '';
    req.on('data', (c: any) => (raw += c));
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
  });

const server = createServer(async (req, res) => {
  const url = new URL(req.url!, `http://localhost:${PORT}`);
  try {
    // ── UI ──
    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(html);
    }

    // ── 決策登錄表 ──
    if (url.pathname === '/api/decisions') {
      return json(res, 200, {
        storeId: STORE_ID,
        groupId: state.storeGroupId,
        decisions: DECISIONS.map((d) => ({
          key: d.key,
          tool: d.tool,
          question: d.question,
          agentId: d.agentId,
          owner: d.owner,
          leadTime: d.leadTime,
          asymmetry: d.asymmetry,
          guardrails: d.guardrails,
          inputs: d.inputs,
        })),
      });
    }

    // ── 熱路徑：決策前撈 directive（不計費） ──
    if (url.pathname === '/api/hot' && req.method === 'POST') {
      const b = await readBody(req);
      const d = byKey(b.decisionKey);
      if (!d) return json(res, 400, { error: '未知的 decisionKey' });
      const args = d.buildArgs({ store: STORE_ID, ...b.inputs });
      const t0 = Date.now();
      const hit = await brain.hot(
        { tool: d.tool, args },
        { userId: b.userId, agentId: d.agentId, task: d.question },
      );
      return json(res, 200, {
        tool: d.tool,
        args,
        ms: Date.now() - t0,
        storeWideCount: hit.storeWideCount,
        personalCount: hit.personalCount,
        directives: hit.data.map((r: any) => ({ id: r.id, type: r.type, text: r.text })),
        roleView: renderForRole(b.role, d, hit.data as any),
      });
    }

    // ── 回饋迴路：寫回結果 ──
    if (url.pathname === '/api/learn' && req.method === 'POST') {
      const b = await readBody(req);
      const d = byKey(b.decisionKey);
      if (!d) return json(res, 400, { error: '未知的 decisionKey' });
      const args = d.buildArgs({ store: STORE_ID, ...b.inputs });
      const messages = buildTrace({
        decision: d,
        args,
        recommended: b.recommended,
        disposition: b.disposition,
        actual: b.actual,
        reason: b.reason,
        result: b.result,
      });
      const job = await brain.learn(messages, {
        userId: b.userId,
        convId: `ui-${d.key}-${Object.values(args).join('-')}-${b.nonce ?? '1'}`,
        agentId: d.agentId,
      });
      const done = job.status === 'succeeded' ? job : await brain.jobs.pollUntilDone(job.id);
      return json(res, 200, {
        status: done.status,
        created: (done.result?.memories_created ?? []).map((m: any) => ({
          type: m.type,
          text: m.text,
        })),
        note: 'ingest 回傳的 type 一律是 fact；directive 分類只在 trigger 結果看得到',
        trace: messages,
      });
    }

    // ── 冷路徑：跨池推理（計費） ──
    if (url.pathname === '/api/cold' && req.method === 'POST') {
      const b = await readBody(req);
      const r = await brain.cold(b.query, { userId: b.userId, agentId: AGENT.DIAGNOSTIC });
      return json(res, 200, { prompt: r.prompt });
    }

    res.writeHead(404).end('not found');
  } catch (e: any) {
    console.error(e);
    json(res, 500, { error: e?.message ?? String(e) });
  }
});

server.listen(PORT, () => console.log(`\n▸ http://localhost:${PORT}\n`));
