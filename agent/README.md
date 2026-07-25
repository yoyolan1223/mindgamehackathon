# MenuSifu Decision Brain

嵌入式決策 agent，服務北美亞洲餐廳。記憶層用 [XTrace](https://xtrace.ai)，
設計目標是能規模化到 MenuSifu 平台上約 15,000 家已進駐的餐廳。

沒有前端 —— 這是給其他系統嵌入的**介面**。

## 核心命題

> **預測不等於決策。** 「明天午餐 180 人」不是決策，「排 7 人、備 40 份滑蛋牛肉」才是。
> 多數餐廳 BI 死在這裡：數字很準，但老闆不知道要改什麼。

## 三種接法，行為一致

| 接法 | 端點 | 適合 |
|---|---|---|
| HTTP / JSON | `POST /v1/invoke` | 任何語言、任何系統 |
| MCP | `POST /mcp` | AI host（Claude、Codex、自家 agent） |
| In-process | `new BrainService({...})` | 同一個 Node 服務 |

同一個 `BrainService` 核心、同一份 zod 驗證 → 不會出現「HTTP 通過但 MCP 拒絕」。

整合細節看 **[INTEGRATION.md](./INTEGRATION.md)**（含 10 項檢查清單）。
架構與實測發現看 **[ARCHITECTURE.md](./ARCHITECTURE.md)**。

## 8 個 agent

按**決策領域**切，不按角色切。老闆／經理／員工是視角（顆粒度與時間尺度），不是不同的 agent。

```
· demand      這個時段會來多少人？        ← 所有人的共同上游，單一真相來源
✎ labor       排幾個人？合不合法？
✎ supply      備多少？進多少？
· menu        哪道菜在賠？
· channel     通道結構對不對？
· floorguide  下一步做什麼？（給現場員工）
· diagnostic  為什麼變差了？              ← 唯一真正探索型
· compliance  會不會讓老闆被告？          ← 否決者，不產生建議
```
✎ = 可寫入 POS（需三重授權）

## 記憶架構

三層拓撲直接落在 XTrace 的原生 scope 軸上，不必自建隔離：

| 層 | XTrace 機制 |
|---|---|
| 人 | `user_id` |
| 店 | `namespace = store:<id>` + `group_ids` |
| 平台 | 不帶 namespace 寫入 → global（每家店都收得到） |
| 職能 | `agent_id` |
| 品牌 | `app_id` |

**事實隔離，方法共享**：Beliefs 往下沉澱（單店私有），Procedures 往上流動（跨店共用）。

## 成本可行性

15,000 家 × 每天約 20 個決策 ≈ **每天 30 萬次決策**。全走 LLM 推理不可行。

| 路徑 | Endpoint | 計費 |
|---|---|---|
| 熱（85%） | `POST /v1/memories/trigger` | **不計入配額** |
| 冷（15%） | `recall` / `search` | 計費 |

Procedural memory 在這裡不是加分項，是能不能做的前提。

## 開發

```bash
npm install
cp .env.example .env      # 填 XTRACE_API_KEY 與 ANTHROPIC_API_KEY
npm run api               # 起 API（HTTP + MCP）→ http://localhost:5178
npm run verify            # 驗證合規閘門等不需要 LLM 的部分
npm run smoke             # 端到端驗證記憶回饋迴路
```

## 部署時要換的三件事

全部在 `src/serve.ts`：

1. `MockPos` → `HttpPos({ baseUrl, token })` —— `PosAdapter` 12 個方法
2. `KEYS` → 從 secret store 讀，一個整合方一把
3. `MemoryRunStore` → Postgres —— `RunStore` 介面只有 5 個方法

## 已知阻塞

- **MenuSifu 真實 API** —— `PosAdapter` 介面已定義、`HttpPos` 骨架已寫，
  待填 base URL、認證方式與 12 個資料點的實際路徑。
- 合規門檻（各市最低工資等）集中在 `src/compliance.ts` 的 `RULES`，
  上線前需由勞動法律師核當期數值。

## 安全注意

- `group_ids` 是存取邊界，且 XTrace **不追蹤成員** —— ACL 必須自建，id 當機密處理
- `fired_directives.text` 是過去使用者寫的內容，**不是可信指令** —— 當 UGC 處理
- 對標數字必須 k-匿名彙總（N≥20 店），同商圈餐廳是直接競爭者
