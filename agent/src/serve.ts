/**
 * 進程入口。把 POS adapter、service key、記憶層接起來然後開埠。
 *
 *   npm run api    →   http://localhost:5178
 *
 * 正式部署要換的三件事（都在這個檔案裡，其他不動）：
 *   1. MockPos       → HttpPos({ baseUrl, token })
 *   2. KEYS          → 從你的 secret store 讀，一個外部系統一把
 *   3. MemoryRunStore → Postgres 實作（RunStore 介面只有 5 個方法）
 */
import { BrainService, FileRunStore, type ServiceKey } from './service.js';
import { createHttpApi } from './http.js';
import { MockPos } from './pos.js';
import { SimrestoPos } from './simresto.js';

const PORT = Number(process.env.PORT ?? 5178);
const STORE_ID = process.env.STORE_ID ?? 'golden-wok';

/**
 * 預設接真實的 simresto（brief §1：只走 HTTP、不共用 DB）。
 * 設 USE_MOCK=1 可退回內建 mock，方便在沒起 simresto 時測契約。
 */
const pos = process.env.USE_MOCK === '1' ? new MockPos() : new SimrestoPos();

// ⚠ demo 用。正式環境從 secret store 讀，並且一個整合方一把 key。
const KEYS: ServiceKey[] = [
  {
    key: process.env.BRAIN_KEY_POS ?? 'demo_pos_key',
    caller: 'menusifu-pos',
    stores: [STORE_ID], // 明確列出，不要用 '*'
    canWrite: true,
  },
  {
    key: process.env.BRAIN_KEY_READONLY ?? 'demo_readonly_key',
    caller: 'partner-dashboard',
    stores: [STORE_ID],
    canWrite: false, // 即使請求帶 allow_writes 也會被 403
  },
];

const service = new BrainService({
  pos,
  keys: KEYS,
  // 落地保存，否則重啟後 run_id 查不到，回饋會 404 —— 學習迴路會靜默斷掉
  runs: new FileRunStore(new URL('../.runs.json', import.meta.url).pathname),
  xtraceApiKey: process.env.XTRACE_API_KEY,
  storeGroups: {
    // 由 .store.json 或你的 DB 提供；group id 是存取邊界，當機密處理
    [STORE_ID]: process.env.STORE_GROUP_ID ?? '',
  },
  onWebhook: async (event, payload) => {
    // 正式環境：帶簽章 POST 到整合方登記的 URL
    console.log(`[webhook] ${event}`, JSON.stringify(payload).slice(0, 200));
  },
});

createHttpApi(service).listen(PORT, () => {
  console.log(`\n▸ MenuSifu Decision Brain API  http://localhost:${PORT}`);
  console.log(`  HTTP   GET  /v1/catalog · POST /v1/invoke · POST /v1/feedback`);
  console.log(`  MCP    POST /mcp`);
  console.log(`  Snap   GET  /v1/stores/${STORE_ID}/snapshot`);
  console.log(`  Spec   GET  /v1/openapi.json`);
  console.log(`  UI     GET  /            (operator console)\n`);
  console.log(`  POS    ${process.env.USE_MOCK === '1' ? 'MockPos（內建假資料）' : `simresto @ ${process.env.SIMRESTO_BASE_URL ?? 'http://127.0.0.1:8000'}`}\n`);
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log('  ⚠ 缺 ANTHROPIC_API_KEY —— /v1/invoke 會回 upstream_model_error');
    console.log('    契約、授權、冪等、MCP 交握不受影響，可以先測。\n');
  }
});
