/**
 * Serverless 用的 run 紀錄儲存。
 *
 * 為什麼需要：Vercel 的檔案系統是唯讀的（除了 /tmp，而 /tmp 不跨 invocation 共享），
 * 所以 FileRunStore 在雲端等於沒有持久化 —— run_id 查不到 → 回饋拿 404 →
 * **學習迴路會靜默斷掉**。這是這個系統最不能壞的一環。
 *
 * 行為：
 *   有 Upstash/Vercel KV 的環境變數 → 用 Redis REST（跨 invocation 有效）
 *   沒有                            → 退回記憶體，並在啟動時明確警告
 *
 * 刻意不靜默降級：沒有持久化就要吵，否則上線後沒人會發現回饋全部掉了。
 */
import type { RunRecord, RunStore } from './service.js';

const KEY_PREFIX = 'brain:run:';
const IDEM_PREFIX = 'brain:idem:';
/** 30 天後過期 —— 回饋通常在幾天內就會送回來 */
const TTL_SECONDS = 60 * 60 * 24 * 30;

export interface KvConfig {
  url: string;
  token: string;
}

/** 從常見的環境變數命名中找出 Redis REST 憑證。 */
export function resolveKvConfig(env = process.env): KvConfig | null {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL || env.REDIS_REST_URL;
  const token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN || env.REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ''), token } : null;
}

export class KvRunStore implements RunStore {
  constructor(private cfg: KvConfig) {}

  private async cmd<T>(...args: (string | number)[]): Promise<T> {
    const r = await fetch(this.cfg.url, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.cfg.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(args.map(String)),
    });
    if (!r.ok) throw new Error(`KV ${args[0]} → ${r.status} ${await r.text()}`);
    const { result } = (await r.json()) as { result: T };
    return result;
  }

  async put(r: RunRecord) {
    await this.cmd('SET', KEY_PREFIX + r.run_id, JSON.stringify(r), 'EX', TTL_SECONDS);
  }

  async get(id: string) {
    const raw = await this.cmd<string | null>('GET', KEY_PREFIX + id);
    return raw ? (JSON.parse(raw) as RunRecord) : undefined;
  }

  async byIdempotency(k: string) {
    const id = await this.cmd<string | null>('GET', IDEM_PREFIX + k);
    return id ? this.get(id) : undefined;
  }

  async linkIdempotency(k: string, runId: string) {
    await this.cmd('SET', IDEM_PREFIX + k, runId, 'EX', TTL_SECONDS);
  }

  async markFeedback(id: string) {
    const r = await this.get(id);
    if (!r) return;
    r.feedback_received = true;
    await this.put(r);
  }
}
