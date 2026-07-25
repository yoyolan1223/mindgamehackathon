# Build Brief — Restaurant Platform Simulator (codename: `simresto`)

> 給 Claude Code 的建置說明書。目標是**在沒有真實餐廳資料/系統的情況下**,做出一個「會運轉的餐廳 + 模擬版 POS 平台」,讓我可以 demo 我的 AI agent 如何**外掛式嵌入**一個真實餐廳系統(對標 MenuSifu)。

---

## 0. 一句話目標 (The thesis)

做一個模擬餐廳平台,它對外暴露的整合介面(REST API + webhooks + 外掛註冊)**在形狀上等於真實 MenuSifu 會給第三方外掛的介面**。demo 時我的 agent 連上這個模擬器就能運作;上線時只要把 `base_url` 與 auth 換成真平台,agent 幾乎不用改。

所以這個專案的價值不在「假資料有多像」,而在**整合縫 (integration seam) 有多真**。這是最高優先。

---

## 1. 核心設計原則 (Design principles)

1. **Agent 與平台完全解耦**:agent 只透過 HTTP(REST + webhook)跟模擬器溝通,不共用資料庫、不 import 對方程式碼。這樣才能證明「這是外掛,不是內建」。
2. **模擬器要「活的」**:有一個時間引擎 (tick) 持續產生訂單、消耗庫存、累積人力成本、偶爾冒出評論與突發事件。demo 時畫面是動的,不是靜態假資料。
3. **可重現**:所有隨機用固定 seed,支援 `--scenario` 選不同劇本(忙碌店 / 掙扎中的店 / 剛開幕),同一場 demo 每次跑出來一樣。
4. **一鍵啟動**:`make demo` 或 `docker compose up` 就能跑起整套(模擬器 + agent + dashboard)。
5. **MenuSifu 對照可辯護**:每個 endpoint 都能對應到 MenuSifu 真實有的能力(見 §11 對照表),讓 pitch 敘事站得住。

---

## 2. 系統架構 (Architecture)

四個部分,分成獨立可跑的服務:

```
┌─────────────────────┐        webhooks (push)      ┌──────────────────┐
│  Simulation Core    │ ──────────────────────────▶ │                  │
│  (餐廳數位分身 tick) │                             │   My AI Agent    │
│                     │        REST API (pull)      │  (外掛,獨立服務) │
│  Platform API Layer │ ◀────────────────────────── │                  │
│  (模擬 MenuSifu)    │        actions (callback)   │                  │
└─────────┬───────────┘ ◀────────────────────────── └──────────────────┘
          │ SSE / websocket (live events)
          ▼
┌─────────────────────┐
│   Demo Dashboard    │  左:餐廳在運轉  右:agent 在看什麼、決定什麼、注入什麼
└─────────────────────┘
```

- **Simulation Core** — 餐廳的數位分身 + tick 引擎(產生訂單、庫存、班表、評論、事件)。
- **Platform API Layer** — 對外的 REST + webhook + 外掛註冊,模擬 MenuSifu 的第三方介面。**這是重點。**
- **My AI Agent** — 我的外掛,獨立服務,只走 HTTP。內含一個 reference 實作(見 §7)。
- **Demo Dashboard** — 給 pitch 觀眾看的畫面,能看到「agent 已連上平台」這個時刻。

---

## 3. 資料模型 (Data model / entities)

用 SQLite,以下為核心 table(欄位可增,但這些是 demo 必需)。命名對齊真實 POS 常見結構。

- **restaurant** — `id, name, name_zh, cuisine (預設 Asian), city, seats, opening_hours, headcount`
- **menu_item** — `id, name_en, name_zh, category, price, food_cost, is_available, modifiers(json)`
- **order** — `id, channel (dine_in|online|doordash), status (open|in_kitchen|ready|completed|voided), created_at, completed_at, table_no, subtotal, tax, tip, total`
- **order_line** — `id, order_id, menu_item_id, qty, modifiers(json)`
- **payment** — `id, order_id, amount, tip, method (card|cash|wallet), processor, settled_at`
- **staff** — `id, name, role (server|cook|manager|cashier), hourly_wage, is_active`
- **shift** — `id, staff_id, start_at, end_at, sales_attributed`  ← 用來算人力成本與人效
- **inventory_item** — `id, name, unit, stock_qty, reorder_threshold, unit_cost`
- **review** — `id, source (yelp|google|first_party), rating, text, created_at, sentiment(nullable)`
- **inspection** — `id, date, score, grade, violations(json)`  ← 稽查風險用
- **benefits_profile** — `id, plan_type, carrier, monthly_premium, enrolled_count, renewal_date`  ← Form 5500 benchmark 用(見 §9)

> **注意**:`review.sentiment`、`benefits benchmark` 這類「洞察欄位」**留空**,由 agent 去填/去算——這正是我要 demo 的價值,不能讓模擬器自己算掉。

---

## 4. 模擬引擎 (Simulation engine)

- **Tick loop**:一個可調速的時鐘(demo 時 1 real second = 5 sim minutes,可用 `--speed` 調),推進模擬時間。
- **每日曲線**:訂單依午餐(11:30–13:30)與晚餐(18:00–20:30)雙峰分布產生;非尖峰低量。
- **連鎖效果**:每筆訂單 → 扣對應 `inventory_item` 庫存、產生 `payment`、把銷售歸到當班 `shift`。
- **事件注入 (incidents)**,可隨機或用 scenario 腳本觸發,產生 webhook:
  - 晚餐尖峰人手不足 → 出餐變慢 → 幾筆負評湧入(「等超久」「菜涼了」)
  - 某食材低於 `reorder_threshold`
  - 一次稽查,產生 `inspection` 紀錄與若干違規
- **Scenarios**(`--scenario`):`healthy`(穩定)、`struggling`(利潤薄、負評多、保險偏貴)、`new_opening`(資料稀疏)。demo 主打 `struggling`,因為 agent 能救的空間最大。
- **固定 seed** 保證可重現。

---

## 5. 平台 API 介面 (Platform API — 最關鍵的部分)

用 **FastAPI**,自動產生 OpenAPI/Swagger doc(`/docs`)。全部走 API key auth(header `X-Api-Key`),模擬真實平台發給外掛的憑證。

### 5.1 REST (pull) — agent 讀狀態
```
GET  /v1/restaurant
GET  /v1/menu
GET  /v1/orders?status=&since=            # 支援增量拉取
GET  /v1/orders/{id}
GET  /v1/payments?since=
GET  /v1/staff
GET  /v1/shifts?date=
GET  /v1/inventory
GET  /v1/reviews?since=
GET  /v1/inspections
GET  /v1/benefits                         # 目前保險方案
```

### 5.2 Webhooks (push) — 平台主動通知 agent
外掛註冊時提供 callback URL 與訂閱事件。事件範例:
```
order.created / order.completed / order.voided
payment.settled
inventory.low
review.received
inspection.completed
shift.started / shift.ended
```
Payload 用標準 envelope:`{ event, occurred_at, data }`,並附 `X-Signature`(HMAC,用外掛 secret 簽章),讓 demo 展示「真實平台會驗簽」。

### 5.3 外掛註冊 + 動作回寫 (extension registration + action callback)
這是「外掛」感的靈魂:
```
POST /v1/extensions/register
  body: { name, callback_url, subscribed_events[], scopes[] }
  → 回傳 { extension_id, api_key, webhook_secret }

POST /v1/actions            # agent 把它的產出「注入」回平台
  body: { type, payload }
  type 範例:
    - "alert.create"            (營運警示,會出現在 dashboard)
    - "reorder.suggest"         (建議補貨)
    - "review.reply_draft"      (草擬回覆)
    - "report.attach"           (掛一份 benchmark 報告到 restaurant)
    - "staffing.recommend"      (排班建議 + 預估成本/營收影響)
```
`scopes[]` 用來 demo 權限邊界(例如外掛只能 `read:orders`、`write:alerts`,不能碰 payment),呼應「不干擾平台原本運作」。

---

## 6. Demo 介面 (Dashboard)

一頁式,左右分屏:

- **左:餐廳在運轉** — 即時訂單流(tick 進來的)、今日銷售/人力成本/庫存水位、評論 feed。透過 SSE 即時更新。
- **右:Agent 面板** — 顯示 agent 現在看到的事件、它的推理摘要、以及它透過 `/v1/actions` 注入的東西(警示、建議、報告)。
- 頂部一個明顯的狀態:**"Extension connected ✓"**,並顯示訂閱了哪些事件、拿到哪些 scopes。這就是 pitch 觀眾要看到的「嵌入」瞬間。

UI 別過度設計,清楚、會動、看得懂因果就好。

---

## 7. Agent 整合參考實作 (Reference agent)

放在獨立資料夾 `/agent`,獨立服務。**只透過 §5 的 API 溝通。** 用 Anthropic API 當推理核心。

### 主 demo 迴圈(最有說服力的一條)
1. 訂閱 `review.received` 與 `order.completed`。
2. 晚餐尖峰,負評湧入(webhook push)。
3. Agent 拉 `/v1/shifts` 與 `/v1/orders`,發現負評時段與**該時段人手不足 + 出餐延遲**相關。
4. Agent 透過 `POST /v1/actions` 注入 `staffing.recommend`:建議尖峰加一名 server,附**預估成本(來自 wage)vs 預估挽回營收/評分**。
5. Dashboard 右側即時顯示這條建議 → 觀眾看到「外掛 agent 讀了平台資料、做了平台沒做的判斷、把價值寫回平台」。

### 同一整合層支援的其他能力(列為 capabilities,demo 可選)
- **保險/人力成本 benchmark**:讀 `/v1/benefits` + `/v1/staff`,對照 Form 5500 衍生的行情表(§9),`report.attach` 一份「同規模亞洲餐廳保險成本對照 + 續約窗口」。
- **稽查風險**:讀 `/v1/inspections` 歷史 + 營運資料,`alert.create` 預警高風險項目。
- **負評轉修復單**:對負評做情緒/主題萃取,`review.reply_draft` + `alert.create` 指出是哪個環節。

> 若要換成**軌道 1 消費者 agent**:整合層不變,agent 改成呼叫 `/v1/menu` 做探索/推薦,並用 `POST /v1/orders` 下單即可。

---

## 8. 技術棧 (Recommended stack)

- **Simulator + API**:Python 3.11 + **FastAPI** + **SQLite**(自動 Swagger、webhook、輕量)。tick 用 `asyncio` 背景任務。
- **Agent**:Python,獨立服務,`httpx` 打 API,Anthropic SDK 做推理。
- **Dashboard**:輕量前端(Vite + React,或 Next.js 都可),用 **SSE** 接即時事件。
- **一鍵啟動**:`Makefile`(`make demo`)或 `docker-compose.yml`,同時起 simulator、agent、dashboard,並自動 seed。
- **設定**:`.env`(`ANTHROPIC_API_KEY`、`SIM_SPEED`、`SCENARIO`)。

---

## 9. 用公開資料增加擬真度 (Optional realism layer)

- **評論文字**:seed 一批餐廳風格評論。**注意授權**:Yelp / Google Local(UCSD)開放資料集是**僅限學術用途**,適合私下 demo 與原型,**不要打包進上線產品**。安全做法是用它們**啟發**生成一批合成評論存進 repo,或只放少量、標註來源。
- **保險 benchmark 表**:從 DOL Form 5500(EBSA,可商用公開資料)整理一張小型 lookup:`metro × headcount_band → 典型月保費 / 常見承保商`。讓 agent 的 benchmark 輸出看起來是真的行情。放 `data/form5500_benchmark.csv`。
- **稽查違規類型**:violations 的種類參考 NYC DOHMH 稽查公開資料的分類(員工衛生、食物溫度、除蟲…),讓 `inspection` 擬真。

這些都是「讓 demo 可信」的點綴,不是核心;核心永遠是 §5 的整合縫。

---

## 10. 範圍 (Scope)

**MVP(先做,為了 demo)**
- 單一餐廳 + menu + tick 訂單 + payment + staff/shift + 庫存 + 評論 feed
- 完整 §5 API(REST + webhook + 外掛註冊 + actions)
- §7 的主 demo 迴圈(負評 → 排班建議回寫)
- §6 dashboard
- `struggling` scenario + 固定 seed + `make demo`

**之後(demo 站穩再加)**
- 多餐廳、DoorDash 通路模擬、更多 scenario
- benchmark / 稽查 / 消費者 agent 的完整能力
- 事件 replay 與變速控制、匯出 demo 錄影用的腳本模式

---

## 11. MenuSifu 對照表 (讓 pitch 敘事站得住)

| 模擬器 (`simresto`) | 對應 MenuSifu 真實能力 |
|---|---|
| `/v1/menu`, `/v1/orders`, `/v1/payments` | POS + 線上點餐 + 支付 (USEZPAY) |
| `/v1/staff`, `/v1/shifts` | 員工管理 / 排班 |
| `/v1/inventory` | 庫存管理 |
| `/v1/reviews` | 行銷 / 口碑 (MEALKEYWAY) |
| webhook `order.*` | 即時訂單事件流 |
| `/v1/extensions/register` + scopes | 第三方外掛 / 生態系整合 |
| `POST /v1/actions` | 把外掛產出寫回平台報表/警示 |

demo 一句話:**「我連的是模擬器,但每個 endpoint 都對得上 MenuSifu 已經有的能力;換掉網址就是真的。」**

---

## 12. 交付與驗收 (Deliverables & acceptance)

1. 單一 repo,`make demo` 一鍵起三個服務並自動 seed。
2. `/docs` 有可互動的 OpenAPI 文件。
3. 跑 `struggling` scenario,dashboard 左側可見訂單即時流入、庫存下降、負評出現。
4. Agent 啟動後 dashboard 頂部顯示 **"Extension connected ✓"** 與訂閱事件。
5. 負評事件觸發後 60 秒內,右側出現 agent 的 `staffing.recommend`,含成本/營收估算。
6. Agent 程式碼中,平台連線只靠 `BASE_URL` + `API_KEY` 兩個變數 —— 證明可一鍵切到真平台。
7. `README.md`:如何跑、如何換 scenario、如何把 agent 指向真實 MenuSifu(留一節 `## Going live`)。

---

## 13. 給 Claude Code 的第一個指令 (Kickoff prompt)

> 貼這段開場給 Claude Code:

「請依照 `restaurant-simulator-brief.md` 建置 `simresto`。**先做 §10 的 MVP**。第一步只做三件事並讓我確認:(1) FastAPI 專案骨架 + SQLite schema(§3 全部 table)+ seed script(`struggling` scenario);(2) §5.1 的 REST endpoints,先能讀到 seed 資料;(3) `/docs` 可開。tick 引擎、webhook、agent、dashboard 等我確認 schema 後再做。過程中如遇 §3 欄位不足,提出建議再改,不要自行擴張範圍。」

---

*本 brief 的參考 agent 預設為軌道 2 營運助手。若要改 demo 軌道 1 消費者 agent,只需調整 §7,§1–6、§8–12 不變。*
