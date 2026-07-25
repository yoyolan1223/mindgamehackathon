/**
 * 單一組態入口。本機 server 與 Vercel function 都從這裡取 service，
 * 所以兩邊的行為、授權、儲存策略必然一致。
 *
 * 環境變數
 *   XTRACE_API_KEY      必填。記憶層。
 *   ANTHROPIC_API_KEY   必填（agent 推理）。
 *   BRAIN_KEY_POS       可寫入的服務 key（一個整合方一把）
 *   BRAIN_KEY_READONLY  唯讀的服務 key
 *   STORE_ID            預設 golden-wok
 *   SIMRESTO_BASE_URL   有值就接真平台；沒有或 USE_MOCK=1 就用內建 mock
 *   SIMRESTO_API_KEY    平台憑證
 *   BRAIN_MODEL         預設 claude-sonnet-5（見下方延遲說明）
 *   BRAIN_MAX_STEPS     預設 6
 *   STORE_GROUP_ID      XTrace group id（存取邊界，當機密處理）
 *   KV_REST_API_URL/TOKEN 或 UPSTASH_REDIS_REST_URL/TOKEN → 持久化 run 紀錄
 */
import { createHash } from 'node:crypto';
import { BrainService, MemoryRunStore, type ServiceKey, type RunStore } from './service.js';
import { KvRunStore, resolveKvConfig } from './runstore-kv.js';
import { resolveSettingsStore, FileSettingsStore, type SettingsStore } from './settings.js';
import { MockPos, type PosAdapter } from './pos.js';
import { SimrestoPos } from './simresto.js';

export interface AppConfig {
  storeId: string;
  posLabel: string;
  storeLabel: string;
  model: string;
  maxSteps: number;
  persistence: 'kv' | 'memory' | 'file';
  warnings: string[];
  /**
   * Operator console 專用的臨時 token。
   *
   * 為什麼另外發一把：console 是同源的靜態頁，需要一個能呼叫 /v1/* 的憑證。
   * 直接把 BRAIN_KEY_POS 印進頁面會洩漏真實整合方的 key，所以改發一把
   * 每次啟動都不同、重新部署即失效的 token，權限與範圍一樣受限於同一個 store。
   *
   * 取捨要說清楚：拿到這個網址的人都能讀到它，也就能驅動 agent（會消耗
   * Anthropic 額度）。要對外關閉就設 CONSOLE_ENABLED=0，console 會退回手動輸入 key。
   */
  consoleToken?: string;
}

/**
 * 模型預設 sonnet 而非 opus，理由是延遲：
 * 實測 opus 一次呼叫 88–178 秒（4–5 步工具呼叫），
 * 而 serverless 函式有執行時間上限（Hobby 60s / Pro 300s）。
 * 要最高品質就把 BRAIN_MODEL 設成 claude-opus-5 並確認方案的時限夠。
 */
const DEFAULT_MODEL = 'claude-sonnet-5';

export function buildApp(opts: { runStore?: RunStore; settingsStore?: SettingsStore } = {}) {
  const warnings: string[] = [];
  const storeId = process.env.STORE_ID ?? 'golden-wok';

  if (!process.env.XTRACE_API_KEY) warnings.push('缺 XTRACE_API_KEY —— 記憶層不會運作');
  if (!process.env.ANTHROPIC_API_KEY) warnings.push('缺 ANTHROPIC_API_KEY —— /v1/invoke 會回 upstream_model_error');

  // POS：有 SIMRESTO_BASE_URL 才接真平台。部署到雲端時 localhost 連不到，
  // 所以預設落到 mock，而不是讓每個請求都 502。
  const useMock = process.env.USE_MOCK === '1' || !process.env.SIMRESTO_BASE_URL;
  const pos: PosAdapter = useMock ? new MockPos() : new SimrestoPos();
  const posLabel = useMock
    ? 'MockPos（內建示範資料）'
    : `simresto @ ${process.env.SIMRESTO_BASE_URL}`;
  if (useMock && process.env.VERCEL) {
    warnings.push('未設 SIMRESTO_BASE_URL，使用內建 mock。要接真平台請把 simresto 部署到公開網址後設定此變數。');
  }

  // 儲存：沒有 KV 就會在 serverless 上失去回饋能力，必須吵出來
  let runs = opts.runStore;
  // 呼叫端自帶 store（本機的 FileRunStore）時就照實標示，不要誤報成 memory
  let persistence: AppConfig['persistence'] = runs ? 'file' : 'memory';
  if (!runs) {
    const kv = resolveKvConfig();
    if (kv) {
      runs = new KvRunStore(kv);
      persistence = 'kv';
    } else {
      runs = new MemoryRunStore();
      if (process.env.VERCEL) {
        warnings.push(
          '沒有 KV：serverless 上 run 紀錄不跨 invocation，回饋會 404 —— 學習迴路會斷。' +
          '請在 Vercel Marketplace 加一個 Upstash Redis，或設 KV_REST_API_URL/TOKEN。',
        );
      }
    }
  }

  const keys: ServiceKey[] = [
    { key: process.env.BRAIN_KEY_POS ?? 'demo_pos_key', caller: 'menusifu-pos', stores: [storeId], canWrite: true },
    { key: process.env.BRAIN_KEY_READONLY ?? 'demo_readonly_key', caller: 'partner-dashboard', stores: [storeId], canWrite: false },
  ];

  const consoleEnabled = process.env.CONSOLE_ENABLED !== '0';
  // ⚠ 必須是決定性的。原本用 randomUUID，serverless 每次冷啟動就換一把，
  // 已載入的頁面 token 立刻失效 → 使用者看到 "Invalid API key"。
  // 從服務 key 推導：跨實例、跨冷啟動都一致，且不知道服務 key 就推不出來。
  const consoleToken = consoleEnabled
    ? 'con_' + createHash('sha256')
        .update(`console:${storeId}:${process.env.BRAIN_KEY_POS ?? 'demo_pos_key'}`)
        .digest('hex').slice(0, 32)
    : undefined;
  if (consoleToken) {
    keys.push({ key: consoleToken, caller: 'operator-console', stores: [storeId], canWrite: true });
  }
  if (process.env.VERCEL && !process.env.BRAIN_KEY_POS) {
    warnings.push('BRAIN_KEY_POS 未設，正在使用公開的示範 key。上線前務必換掉。');
  }

  // 設定（priorities）：同樣的持久化問題，同樣的解法
  let settings = opts.settingsStore;
  if (!settings) {
    const r = resolveSettingsStore();
    if (r.kind === 'kv') {
      settings = r.store;
    } else if (process.env.VERCEL) {
      // 沒有 KV 時退到 /tmp：同一個 warm 實例內保得住，冷啟動才會遺失。
      // 比純記憶體好（一次 demo 通常在同一個實例內完成），但不是真正的持久化。
      settings = new FileSettingsStore('/tmp/brain-settings.json');
      warnings.push(
        '沒有 KV：優先順序寫在 /tmp，同一個實例內有效，冷啟動後會遺失。' +
        '加一個 Upstash Redis 就會自動改用 KV（程式碼不用改）。',
      );
    } else {
      settings = r.store;
    }
  }

  const model = process.env.BRAIN_MODEL ?? DEFAULT_MODEL;
  const maxSteps = Number(process.env.BRAIN_MAX_STEPS ?? 6);

  const service = new BrainService({
    pos, keys, runs,
    xtraceApiKey: process.env.XTRACE_API_KEY,
    storeGroups: { [storeId]: process.env.STORE_GROUP_ID ?? '' },
    defaultModel: model,
    defaultMaxSteps: maxSteps,
    settings,
    onWebhook: async (event, payload) => {
      console.log(`[webhook] ${event} ${JSON.stringify(payload).slice(0, 200)}`);
    },
  });

  const config: AppConfig = {
    storeId, posLabel,
    storeLabel: useMock ? 'Demo Sichuan SV' : 'simresto store',
    model, maxSteps, persistence, warnings, consoleToken,
  };
  return { service, config };
}
