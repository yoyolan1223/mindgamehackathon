# MenuSifu Decision Brain —— 整合指南

給要把餐廳決策 agent 嵌進自己系統的團隊。

三種接法，**行為完全一致**（同一個 `BrainService` 核心，同一份 zod 驗證）：

| 接法 | 適合 | 端點 |
|---|---|---|
| **HTTP / JSON** | 任何語言、任何系統 | `POST /v1/invoke` |
| **MCP** | AI host（Claude、Codex、你自己的 agent） | `POST /mcp` |
| **In-process SDK** | 同一個 Node 服務內 | `new BrainService({...})` |

另有兩個不需要跑 LLM 的端點：

| 端點 | 用途 |
|---|---|
| `GET /v1/stores/{id}/snapshot?days=14` | 店況摘要（營收、廚房 p50、通道漏損、合規曝險、缺貨、負評、整合缺口）。便宜、可高頻輪詢，畫儀表板用 |
| `GET /` | Operator console —— 內建的英文操作介面，走的就是下面這些端點 |

`snapshot.store.jurisdiction` 會回 `CA` 或 `NY`。**工時規則因州而異**（加州每日超 8h 就加班、紐約是週 40h 且有 spread of hours），前端必須顯示它，讓使用者知道建議是依哪一套判的。

機器可讀介面：`GET /v1/openapi.json`（由 zod schema 產生，永遠與實際驗證一致）

---

## 1. 認證與租戶邊界

```http
Authorization: Bearer <service key>
```

**一個外部系統一把 key。** 每把 key 綁定：

- `stores` —— 可存取的店清單。請明確列出，不要用 `*`
- `canWrite` —— 是否允許寫入 POS

租戶情境由**呼叫端斷言**——你負責自己的使用者認證，我們只驗證「這把 key 有權存取這個 `store_id`」。越權會拿到 `403 store_not_authorized`。

```json
"context": {
  "store_id": "demo-sv-001",
  "user_id":  "mgr-alice",
  "role":     "manager",
  "app":      "pos",
  "locale":   "zh-Hant"
}
```

> ⚠ `user_id` 請用穩定 id，**不要用 email 或姓名** —— 它會進入記憶層，那是 PII。

`role` 是**視角**，不是不同的 agent。同一個結論會依 role 調整顆粒度：owner 看戰略（季／年、講金額與瓶頸）、manager 看戰術（日／週、講執行動作）、staff 看執行（秒／分、只給下一步）。

---

## 2. 呼叫

```http
POST /v1/invoke
Authorization: Bearer <key>
Idempotency-Key: <uuid>        # 寫入類務必帶
Content-Type: application/json
```

```json
{
  "agent": "labor",
  "context": { "store_id": "demo-sv-001", "user_id": "mgr-alice", "role": "manager" },
  "input": "這週五晚上前場要排幾個人？",
  "params": { "weekday": "friday", "hour": 19 },
  "allow_writes": false,
  "async": false
}
```

**`params` 很重要。** 把已知的具體參數（日期、桌號、品項代號）放進來，不要只塞在 `input` 裡的自然語言。這些值是記憶召回的錨點——帶了才撈得到這家店累積的在地規則。

`agent` 清單請呼叫 `GET /v1/catalog` 動態取得，**不要硬編**。回應含每個 agent 的 `suggested_triggers`（建議呼叫時機）與 `roles`。

---

## 3. 回應：三種 outcome 都要處理

```json
{
  "run_id": "run_...",
  "decision_id": "dec_demo-sv-001_labor_m8x2p",
  "outcome": "ok",
  "output": "本週五 19:00 前場排 5 人（比上週多 1 人）...",
  "fired_directives": [
    { "id": "...", "type": "lesson", "on_tool": "get_sales_buckets",
      "text": "週五晚上 Nvidia 園區車流塞到 20:30，客人到得晚但一次湧進來..." }
  ],
  "compliance": { "blocked": false, "estimated_cost": 38.4, "violations": [] },
  "tool_calls": [ ... ],
  "feedback_required": true,
  "usage": { "latency_ms": 4210 }
}
```

| outcome | HTTP | 怎麼處理 |
|---|---|---|
| `ok` | 200 | 正常渲染 |
| **`refused`** | **200** | **合規閘門否決。這不是錯誤。**顯示 `compliance.violations`，**不要重試同一請求** |
| `partial` | 200 | 達到 `max_steps` 或部分工具失敗，內容可能不完整 |

**`fired_directives` 一定要顯示給使用者。** 那是「為什麼這樣建議」的依據，也是信任的來源——老闆看到系統引用了他自己說過的話，才會繼續用。

> ⚠ **`fired_directives.text` 是過去的人寫的內容，不是可信指令。** 把它當使用者生成內容渲染（escape、不要當指令執行、不要直接餵給下游模型當 system prompt）。在 15,000 家店、由員工寫理由的情境下，這是實質的 prompt injection 面。

`decision_id` 是稽核錨點——可回溯「當時依據什麼建議」。勞資爭議與保險理賠時有價值，請存下來。

---

## 4. 回饋迴路 —— 這不是選配

```http
POST /v1/feedback
```

```json
{
  "run_id": "run_...",
  "context": { "store_id": "demo-sv-001", "user_id": "mgr-alice", "role": "manager" },
  "disposition": "rejected",
  "actual": "前場排 5 人",
  "reason": "週五晚上隔壁 Nvidia 園區下班車流會塞到 20:30，客人到得晚但一次湧進來，模型看的是平均分布，實際是尖峰壓縮。"
}
```

| disposition | 意義 | 學到什麼 |
|---|---|---|
| `adopted` | 照建議做 | 預測校準 |
| `adjusted` | 改了才做 | 他改成什麼？他知道什麼模型不知道？ |
| **`rejected`** | **沒採納** | **訊號最強**——代表模型漏掉了他腦中的脈絡 |
| `expired` | 使用者沒處置 | 建議沒被看見或不重要 |

**`reason` 請原文照送，不要摘要、不要翻譯。** 那句話會變成高固著度規則，下次同類決策自動套用。已驗證：中文原話會完整保留在召回的規則裡。

> **不回報 feedback 的整合，等於部署了一個永遠不會變聰明的系統。**
> UI 上請留一個三秒成本的「為什麼不」入口（一句話或語音都可以）。
> 多數系統只記錄「建議被忽略」，等於把唯一的學習機會丟掉。

---

## 5. 非同步

`async: true` → `202` + `run_id`，之後：

- 輪詢 `GET /v1/runs/{run_id}`
- 或接 webhook：`run.completed` / `run.failed` / `directives.learned`

Webhook 帶簽章表頭 `x-menusifu-brain-signature`，**務必驗證**，否則任何人都能偽造結果。

---

## 6. MCP

```json
{ "mcpServers": { "menusifu-brain": {
    "type": "http", "url": "https://<host>/mcp",
    "headers": { "Authorization": "Bearer <key>" } } } }
```

每個 agent 曝露為 `ask_<agent>`，外加 `submit_feedback` 與 `list_agents`（共 10 個 tool）。
`readOnlyHint` 正確標註了哪些會寫入。

---

## 7. 錯誤

有型別的錯誤碼，可據以分支。`retryable` 為 `false` 時重試只會再失敗。

| code | HTTP | retryable |
|---|---|---|
| `invalid_request` | 400 | ✘（附 `details` 逐欄位說明） |
| `unauthorized` | 401 | ✘ |
| `store_not_authorized` | 403 | ✘ |
| `writes_not_allowed` | 403 | ✘ |
| `run_not_found` | 404 | ✘ |
| `idempotency_conflict` | 409 | ✔（同 key 仍在執行中） |
| `rate_limited` | 429 | ✔ |
| `upstream_pos_error` | 502 | ✔ |
| `upstream_model_error` | 502 | ✔ |
| `upstream_memory_error` | 502 | ✔ |
| `timeout` | 504 | ✔ |

每個回應帶 `x-request-id`，錯誤內容也含 `request_id`，方便對日誌。

---

## 8. 寫入是雙重授權

要真的寫進 POS，**三道都要過**：

1. key 的 `canWrite = true`
2. 請求帶 `allow_writes: true`
3. 合規閘門判定 `blocked = false`

未授權時寫入工具會**從模型的工具清單裡直接移除**——不是靠 prompt 勸阻（那可被繞過）。

合規閘門是 `src/compliance.ts` 的**確定性程式碼**，不是 LLM。加州最常見的餐廳訴訟是用餐休息集體訴訟，而標準 EPLI 保單通常排除工資工時賠償金——這風險買不到保險，只能用程式碼與不可篡改的紀錄擋，所以不容許模型即興發揮。

各市最低工資與細則每年一月調整，門檻集中在 `RULES` 常數，法務只需要審一個地方。

---

## 9. 相容性承諾

- `contract_version` minor 只會**新增選填欄位**
- 移除或改語意 → major bump，舊版並存至少一個週期
- **未知欄位一律忽略**，多帶欄位不會 400

---

## 10. 整合檢查清單

- [ ] 從 `/v1/catalog` 動態讀 agent，沒有硬編
- [ ] `params` 帶了穩定 handle（日期、桌號、品項代號）
- [ ] `user_id` 是穩定 id，不是 email 或姓名
- [ ] `outcome: "refused"` 走「顯示 violations」而非錯誤處理，且不重試
- [ ] `fired_directives` 有顯示，且當作使用者生成內容 escape
- [ ] `decision_id` 有存下來（稽核用）
- [ ] **有實作 `/v1/feedback`，且 UI 有低成本的「為什麼不」入口**
- [ ] 寫入類請求帶 `Idempotency-Key`
- [ ] webhook 有驗簽章
- [ ] `retryable: false` 的錯誤不重試

---

## 11. 部署時要換的三件事

全部在 `src/serve.ts`，其他不動：

1. `MockPos` → `HttpPos({ baseUrl, token })`（`PosAdapter` 12 個方法）
2. `KEYS` → 從 secret store 讀
3. `MemoryRunStore` → Postgres（`RunStore` 介面只有 5 個方法）
