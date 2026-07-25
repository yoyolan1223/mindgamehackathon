/**
 * 店設定的儲存（目前只有 priorities）。
 *
 * 與 RunStore 同一個模式，理由相同：Vercel 檔案系統唯讀，
 * 純記憶體在 serverless 上會在冷啟動時遺失。
 *
 *   有 KV 憑證 → Redis REST（跨 invocation 有效）
 *   本機       → JSON 檔
 *   都沒有     → 記憶體，並在啟動時警告
 *
 * priorities 同時也會寫進 XTrace（見 service.setPriorities），
 * 那才是它長期該待的地方 —— 這裡的儲存是為了 UI 能精確讀回，
 * 因為記憶層的檢索是語意的，不適合當設定值的唯一真相。
 */
import { readFile, writeFile } from 'node:fs/promises';
import type { StorePriorities } from './priorities.js';
import { resolveKvConfig, type KvConfig } from './runstore-kv.js';

export interface SettingsStore {
  getPriorities(storeId: string): Promise<StorePriorities | null>;
  setPriorities(storeId: string, p: StorePriorities): Promise<void>;
}

export class MemorySettingsStore implements SettingsStore {
  private m = new Map<string, StorePriorities>();
  async getPriorities(s: string) { return this.m.get(s) ?? null; }
  async setPriorities(s: string, p: StorePriorities) { this.m.set(s, p); }
}

export class FileSettingsStore implements SettingsStore {
  private m = new Map<string, StorePriorities>();
  private ready: Promise<void>;
  constructor(private path: string) { this.ready = this.load(); }
  private async load() {
    try {
      const d = JSON.parse(await readFile(this.path, 'utf8')) as Record<string, StorePriorities>;
      for (const [k, v] of Object.entries(d)) this.m.set(k, v);
    } catch { /* 首次啟動沒有檔案 */ }
  }
  private flush() {
    return writeFile(this.path, JSON.stringify(Object.fromEntries(this.m), null, 2));
  }
  async getPriorities(s: string) { await this.ready; return this.m.get(s) ?? null; }
  async setPriorities(s: string, p: StorePriorities) { await this.ready; this.m.set(s, p); await this.flush(); }
}

export class KvSettingsStore implements SettingsStore {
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
  async getPriorities(s: string) {
    const raw = await this.cmd<string | null>('GET', `brain:prio:${s}`);
    return raw ? (JSON.parse(raw) as StorePriorities) : null;
  }
  async setPriorities(s: string, p: StorePriorities) {
    // 設定不設過期 —— 它是店的長期身分，不是暫存資料
    await this.cmd('SET', `brain:prio:${s}`, JSON.stringify(p));
  }
}

export function resolveSettingsStore(): { store: SettingsStore; kind: 'kv' | 'memory' } {
  const kv = resolveKvConfig();
  return kv ? { store: new KvSettingsStore(kv), kind: 'kv' } : { store: new MemorySettingsStore(), kind: 'memory' };
}
