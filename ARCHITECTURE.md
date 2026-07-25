# MenuSifu 餐廳決策大腦 —— 架構規格

服務對象：MenuSifu 平台上已進駐的約 15,000 家北美亞洲餐廳。
記憶層：XTrace Memory（`@xtraceai/memory` v0.6.0）。

---

## 0. 核心命題

**預測不等於決策。** 「明天午餐 180 人」不是決策，「排 7 個人、備 40 份滑蛋牛肉」才是。
多數餐廳 BI 死在這裡：數字很準，但老闆不知道要改什麼。

所以系統的最小單元不是預測模型，而是**決策物件**：

```
Decision {
  question        用老闆的話：「明天午餐排幾個人？」
  lever           可調的東西＋範圍顆粒度
  lead_time       最晚何時要決定（班表法規／採購截止／備料時程）
  horizon         影響多久
  signals[]       依賴哪些訊號
  context[]       依賴哪些脈絡
  asymmetry       錯多 vs 錯少的代價比   ← 最常被忽略
  guardrails      不可跨越的線（法規／食安／產能上限）
  owner           誰執行
  outcome_metric  事後拿什麼驗
}
```

`asymmetry` 是關鍵：**排班排少的損失遠大於排多**（出餐慢→負評→翻桌率降→小費少→離職，
一次流動成本 $2,000–6,000）；**備料則相反，多備就是丟掉**。同一套模型，兩個決策要往相反方向偏。
沒有這欄，系統會用「最準」優化，結果在人力上災難性地激進。

`lead_time` 決定哪些訊號用得上：兩週後的天氣預報沒有預測力，所以它不能進入班表骨架決策，
只能進入當日微調決策。訊號與決策要按提前期配對，不是全部丟進一個模型。

---

## 1. 五條設計原則

1. **事實隔離，方法共享** —— Beliefs 往下沉澱（單店私有），Procedures 往上流動（跨店共用）
2. **人的知識是 Axiom，模型推論是 Belief** —— 前者永不被自動覆蓋
3. **必須區分「世界變了」與「模型錯了」** —— 否則在結構性轉折上會長期失準
4. **重複的走 Procedure，意外的走 Agent** —— 比例約 85 / 15
5. **每個決策都要成為 Artifact** —— 有版本、有 lineage、可回溯「當時為什麼這樣建議」

### 原則 3 的實例

週一午餐客數掉 30%：
- **模型錯了** → 修正權重
- **世界變了**（隔壁科技公司改成只要求週二到週四進辦公室）→ 舊資料應該被**撤回**，不是拿去平均

把結構性斷裂當噪音，模型會錯好幾個月；把噪音當結構性斷裂，模型會抖動。
向量資料庫式的記憶分不出來，AGM contraction 分得出來。

---

## 2. 三層記憶拓撲 → XTrace 原生軸

**重大發現：這三層不需要自建隔離，XTrace 的 scope 軸原生就能表達。**

| 我們的層 | XTrace 機制 | 說明 |
|---|---|---|
| **L1 人** | `user_id` | 每位老闆／經理／員工。偏好、熟練度、行為模式 |
| **L2 店** | `namespace = store:<id>` | 該店學到的 directive |
| | `group_ids = [grp_<store>]` | 同店成員互通記憶 |
| **L3 平台** | **不帶 namespace 寫入 → global** | 每家店的 `trigger` 都收得到 |
| **職能** | `agent_id` | demand / labor / supply / menu / channel / floorguide / diagnostic / compliance |
| **品牌** | `app_id` | pos / usezpay / mealkeyway / ezcapital |

### 為什麼 `namespace` 是關鍵

XTrace 對 `trigger.namespace` 的定義：

> Narrows recall to directives learned there **plus global ones** — never hides globals,
> so it is always safe to pass.

意思是傳 `namespace: "store:1234"` 會拿到「這家店學到的 ＋ 平台通用的」，
而 A 店學到的東西不會漏到 B 店。**這正是「先驗下發 ＋ 自店覆蓋」，原生支援，不必自己寫繼承邏輯。**

### 冷啟動

新店開機即收得到 global directives（平台累積的通用方法），不是空的。
單機 POS 永遠做不到，平台才有 —— 這是為什麼這套東西長在 MenuSifu 上才成立。

---

## 3. 記憶型別對應

XTrace `MemoryType = fact | artifact | episode | lesson | procedure`

| XTrace | 我們的用途 |
|---|---|
| `fact` | **Belief** —— 這家店的規律（天氣係數≈0、週一午餐=週三55%）。有 supersede chain |
| `procedure` | **方法** —— 怎麼排班、怎麼算備料、出菜順序 |
| `lesson` | **教訓** —— 特別是「不採納的理由」 |
| `artifact` | **決策產出** —— 班表、備料表、診斷報告。有 v1→vN 版本鏈 |
| `episode` | **決策事件** —— 那天發生了什麼 |

`lesson` 與 `procedure` 合稱 **directive**，是 `POST /v1/memories/trigger` 撈的對象。

> **必須設 `agentic: true` 才會產生 directive。** 它才會跑第二輪 facts-only pass
> 來擷取 situated directives。不開就沒有程序記憶，整個熱路徑會是空的。

---

## 4. 決策路徑（七步）

所有決策——不分老闆、經理、員工——走同一條路徑。這是規模化的前提：**一條路徑，多種決策物件**。

```
① TRIGGER    時間排程 / 事件 / 異常偵測
② LOAD       trigger() → 本店 directives ＋ 平台 global        ← 不計費
③ GATHER     訊號：POS 內生 ＋ 天氣 ＋ 交通 ＋ 回饋 ＋ 對標先驗
④ RESOLVE    命中 Procedure（85%）→ 確定性執行
             未命中／異常（15%）→ Agent 探索，事後沉澱成新 Procedure
⑤ GUARD      Axiom 檢查 ← 不可跳過、不可被模型繞過
             法規（休息時間/加班）· 食安 · 廚房產能上限 · 老闆的定論
⑥ DELIVER    Artifact：建議 ＋ 理由 ＋ 金額 ＋ 對標 ＋ 退出選項
⑦ OBSERVE    採納了嗎？改成什麼？結果如何？ → AGM 修正
```

**第 ⑤ 步不能省。** XTrace 明確說 trigger 的回傳是
「advisory, not a mandate」，所以合規守門必須獨立執行，不能靠 recall 結果代替。

### 第 ⑦ 步的三條分支

| 情況 | AGM 操作 | 系統行為 |
|---|---|---|
| 新規律，不衝突 | Expansion | 直接加入，低 entrenchment 起步 |
| 與現有信念衝突 | Revision | 先判定：世界變了 or 模型錯了 |
| 老闆說「不是這樣」 | Contraction | 撤回、保留 lineage、標記所有受影響 artifact |

> **最有價值的訊號是「不採納」。** 它代表模型漏掉了老闆腦中的脈絡。
> 介面上必須留一個三秒成本的「為什麼不」入口（一句話或語音），
> 那句話直接變成高固著度 belief。多數系統只記錄「建議被忽略」，等於把唯一的學習機會丟掉。

---

## 5. Agent 切法：按決策領域，不按角色

### 為什麼不能按角色切三個大腦

1. **會出三個互相矛盾的預測** —— 排班、備料、促銷全依賴「明天來多少人」。
   各自預測 → 老闆看到的和經理看到的不一樣 → 信任殺手。**需求必須是單一真相來源。**
2. **中餐廳角色本來就重疊** —— 老闆就是主廚，老闆娘就是收銀兼經理兼排班。
   切三個 agent，一個人要在三個大腦之間切換。
3. **規模化算不過來** —— 記憶該按店隔離，能力不該按店複製。
4. **合規會被繞過** —— 若「休息時間檢查」長在經理大腦裡，老闆大腦就繞得過去。

### 正確的分解

```
1 個 Store Brain（記憶）
+ N 個 Person Brain（記憶）
+ 一組職能 Agent（能力，全平台共用一套）
× 3 種角色視圖（權限 × 顆粒度 × 語言 × 時間尺度）
```

角色差異是**時間尺度**，不是功能：

| 角色 | 他真正在問的 | 時間尺度 | 迴圈 |
|---|---|---|---|
| 老闆 | 這家店值不值得繼續投？ | 季／年 | 戰略 |
| 經理 | 今天怎麼把事情做對？ | 日／週 | 戰術＋營運 |
| 員工 | 下一步做什麼？ | 秒／分 | 執行 |

同一個結論，三種呈現：

```
Labor Agent 算出：週五 19:00 後場人力不足

→ 老闆：「後場產能是你營收的瓶頸。加一人月增成本 $3,800，
         預估月增營收 $11,000。或考慮中央廚房方案。」
→ 經理：「本週五 19:00 後場排 4 人（原 3 人）。」
→ 員工：「週五 19:00–21:00 你在爐台，加班費 1.5 倍。」
```

`Compliance` 要設計成**否決者而非建議者**——它不產生建議，只否決違規的建議。
對應 Axiom：永不被自動覆蓋。在加州這一條值幾十萬美金。

---

## 6. 成本可行性（規模化的真正瓶頸）

粗估：15,000 家 × 每天約 20 個決策 ≈ **每天 30 萬次決策**。
若每次都要一輪 LLM 推理，經濟上直接死掉。

XTrace 的分工正好對上：

| 路徑 | Endpoint | 計費 | 用量 |
|---|---|---|---|
| **熱** | `POST /v1/memories/trigger` | **不計入月配額** | 85%，每次決策前都可自由呼叫 |
| **冷** | `POST /v1/memories/search` / `recall` | 計費 | 15%，只在跨池推理時 |

官方原文：「this endpoint is **not** metered against the monthly quota —
the hook is meant to be called freely before every tool use.」

> **Procedural memory 在這個案子裡不是加分項，是能不能做的前提。**
> 這是整個提案最強的技術論點。

熱路徑再用 `mode: "retrieve"`（不過 LLM relevance gate）進一步壓低延遲與成本。

---

## 7. 隱私邊界（最高風險區）

**同商圈的兩家餐廳是直接競爭者。** 這讓多租戶隔離的要求比一般 SaaS 嚴格得多。

### 三道防線

1. **Prompted group** —— group 的 `prompt` 決定分類器只在內容確實符合時才 tag。
   店 group 的 prompt 明確排除員工個人私事。
2. **Personal gate** —— XTrace 內建，每條抽出的記憶先判定 personal vs shareable，
   personal 永不被 group-tag，且**fails closed**（判定不可得時留在私人範圍）。
3. **晉升清洗** —— procedure 上流到 global 前，硬性攔截金額／電話／具體百分比。
   實作於 `src/scope.ts: sanitizeForPlatform()`，並要求至少 3 家店驗證。

### 必須自建的部分

> XTrace 明確聲明：group id 是存取邊界，**「the memory service doesn't track membership」**
> —— 你的 client 決定誰屬於哪個 group。

所以 **MenuSifu 必須自建 ACL 層**。在 15,000 租戶下，`grp_` id 洩漏 = 資料洩漏。
group id 要當機密處理，不可出現在前端、URL、log。

### 對標的門檻

對標數字必須是 **k-匿名彙總，N≥20 家店才出數字**。否則在小商圈裡
「同類型中位數」等於直接曝光隔壁那家。

### 一個必須澄清的事實

**XTrace Memory 是託管服務，會做 LLM 抽取 —— 內容確實會到他們伺服器。**
官網宣稱的「homomorphic encryption / 連 XTrace 自己都看不到」屬於
**x-vec**（另一個 Python 產品，內容 AES 加密、向量同態加密、資料留在自己機器）。
兩者是不同產品。如果對外要主張「我們看不到你的資料」，必須用 x-vec，不能用 Memory。

---

## 8. API 使用要點與坑

| 項目 | 內容 |
|---|---|
| 套件名 | **`@xtraceai/memory`**。官網寫的 `npm install xtrace` 是**錯的**——npm 上的 `xtrace` 是無關的第三方套件（函數組合追蹤，作者 brekk，一年多未更新） |
| 認證 | `Authorization: Bearer xtk_…`。`X-Org-Id` 已 deprecated，新整合不要送 |
| Ingest | 預設非同步（`202 + job_id`）；`wait: true` 最多持住 30 秒 |
| **AND/OR** | `search()` 與 **`trigger()`** 多軸都是 **AND（交集）**。只有 `recall({pools})` 的 pool 之間才是 **OR**。`group_ids` 陣列**內部**是 any-of，但與其他軸 AND |
| `action` 欄位 | 是 **`tool`**，不是 `name`（`ActionContext = { tool?, args?, output? }`） |
| 環境 | `mmk_…` key 在 **`api.production.xtrace.ai`** 有效，在 staging 回 401。SDK 預設值已指向 production |
| group 上限 | 每次 ingest 最多 20 個 `group_ids`，超過回 `422` |
| prompt 編輯 | 改 group prompt **不會**回溯重新 tag 既有記憶 |
| Trigger 軸 | 四軸至少要給一個 |
| 版本 | SDK 0.6.0；OpenAPI spec 目前公開在 `api.staging.xtrace.ai` |

---

## 9. 落地順序

| 階段 | 內容 | 為什麼是這個順序 |
|---|---|---|
| **P0** | Belief schema + Decision Registry + 3 個決策物件，單店試點 | 資料模型定錯，後面全錯 |
| **P1** | **員工 Procedural Memory**（訓練／交接／多語） | 最痛、風險最低、**不消耗老闆的信任預算** |
| **P2** | 經理決策 + AGM 回饋迴路 | 開始累積 belief，系統開始變聰明 |
| **P3** | Procedure 晉升 + 對標下發 | 平台效應啟動，此時才需要 15,000 家的規模 |
| **P4** | 跨品牌共用大腦（`app_id` 切換） | 同一顆店大腦服務四條產品線 |

### P1 為什麼是員工

> 中餐廳員工流動率高、語言多元、沒有訓練預算。每一位離職的資深員工，
> 都帶走一整套「這家店怎麼運作」的知識。**Procedural Memory 的本質就是把那套知識留下來。**

而且它不需要消耗老闆的信任預算——它幫的是員工、省的是訓練時間，
老闆不必先相信任何預測就能看到價值。預測型建議留到 P2。

### 信任預算

餐廳老闆對系統的信任是有限額度的，前三次建議錯了就永遠不會再打開。上線順序按風險排：

1. 菜單工程（零風險、資料現成、老闆一看就懂）
2. 同業對標（純資訊、不要求他改任何事，但建立權威感）
3. 備料量建議（錯了只損失食材，不傷客人）
4. 排班建議（風險最高，最後才做）
5. 異常診斷 Agent（要等 belief 累積夠才有用）

### P4 的價值

同一顆店大腦同時餵養四個品牌：POS 學到的營運信念直接成為 EZ Capital 的核准依據；
MealKeyWay 的通道資料直接修正 POS 的排班預測。
這是 MenuSifu 四品牌結構的真正整合點，而不是四個系統各自為政。

---

## 10. 風險

| 風險 | 對策 |
|---|---|
| **Belief 汙染** | 一個員工亂輸入就能污染 store brain。需 entrenchment 分級 + 高固著度信念寫入審核 |
| **Stale belief** | 世界變了但 procedure 還在跑，是這類系統最典型的失效模式。需定期 contraction 檢查 |
| **Group id 洩漏** | id 即存取邊界，且 XTrace 不管成員。必須自建 ACL，id 當機密 |
| **供應商風險** | XTrace 是 pre-seed（$3.3M，Draper 領投），SDK 0.6.0，spec 掛 staging。**建議 Belief schema 與 Decision Registry 自持，XTrace 當可替換的記憶層** |

---

## 11. 實測結果與規格修正（2026-07-25，已對 production API 驗證）

端到端跑通：`grp_…` 建立 → 寫入一次「不採納」決策 → `trigger` 撈回 1 procedure + 1 lesson。
過程中有兩個發現**推翻了原本的寫法**，實作必須照修正版走。

### 修正一：directive 是「符號錨定」的 —— 中文散文寫不進程序記憶

| 實驗 | ingest 內容 | 產出 | `trigger` 結果 |
|---|---|---|---|
| A | 中文散文（「週五晚上隔壁 Nvidia 園區下班車流會塞到 20:30…」） | 4 筆全是 `fact` | **0 筆** |
| B | 同上，改用 `entities: ['schedule_front_of_house', '前場排班']` 明確指定 | — | **0 筆** |
| C | **工具呼叫軌跡形狀**，內文含字面符號 `schedule_front_of_house` | 3 筆 | **✔ 2 筆（1 procedure + 1 lesson）** |

`trigger` 打的是 **symbol tripwire**，而官方對 `args` 的註解是
「the concrete handles (file paths, ids) are the **firing signal**」——
**真正命中的是 `args` 裡的穩定識別符（本例是 `store: "demo-sv-001"`），`tool` 名稱只是輔助。**

> **設計後果（重要）：每個決策都必須被記成「具名工具呼叫 + 穩定識別符」的軌跡，
> 不能只寫自然語言敘述。** Decision Registry 的決策代號就是 tripwire 的符號 ——
> 這反而讓 Decision Registry 從「文件」變成「系統的必要元件」。

實測產出的 composed context 品質很好，經理的一句抱怨被轉成三步程序：

```
## Relevant directives
- **[PROCEDURE]** Decide Friday 19:00 front-of-house staffing for store demo-sv-001.
  1. Call schedule_front_of_house with store demo-sv-001, weekday Friday, and hour 19.
  2. Take the model recommendation.
  3. Add one extra staff before publishing the schedule for this Friday evening slot.
- **[LESSON]** When calling schedule_front_of_house for a Friday evening slot at demo-sv-001,
  add one extra staff beyond the model output before publishing the schedule, because outbound
  traffic from Nvidia campus stays congested until 20:30 and guests arrive late and all at once.
```

### 修正二：`trigger` 的四軸是 AND，熱路徑不可帶 `group_ids`

實測同一個 action，只改 scope 軸：

```
✔  2 筆   user_id 單軸
✔  2 筆   user_id + namespace
✔  2 筆   user_id + 舊group（directive 掛在這裡）
✘  0 筆   user_id + 新group（空）        ← 空 group 一帶進去就全濾掉
✔  2 筆   user_id + [新, 舊]group        ← group_ids 陣列內部是 any-of
✔  2 筆   user_id + agent_id + app_id
✘  0 筆   全帶（user + 新group + agent + app）
```

`trigger` 沒有 `recall` 的 `pools` 機制，**單次呼叫無法 OR**。所以：

1. **店的隔離交給 `namespace`，不要用 `group_ids`。** namespace 本來就是「本店 ＋ global」，
   而帶 `group_ids` 只會把尚未被 tag 到該 group 的 directive 濾掉。
2. **要 OR 就扇出多次呼叫再合併** —— 因為 `trigger` 不計費，這幾乎零成本：
   - ① 全店通用：`namespace + agent_id + app_id`（不綁作者，每位員工都撈得到同一套方法）
   - ② 個人專屬：`namespace + user_id`（他個人的熟練度、被糾正過的習慣）

   實作於 `src/brain.ts: StoreBrain.hot()`，`Promise.all` 併發後按 `id` 去重。
3. `group_ids` 留給**冷路徑** `recall({pools})` —— 那裡才是它該出現的地方。

### 修正三：不要相信 ingest 回傳的 type

`memories_created` 把每一筆都標成 `fact`，但同一筆在 `trigger` 回來時是 `procedure` / `lesson`。
**directive 分類只在 trigger 的結果上看得到**，不要用 ingest 的回應判斷有沒有產出程序記憶。

### 冷路徑另有價值：中文散文照樣可用

即使 A 實驗沒產出 directive，`recall({pools})` 仍撈回結構良好的 677 字 prompt，
依 `store:demo-sv-001` 分節、標註 `[context]` / `[decision]`。
**所以中文自然語言走冷路徑完全可用，只有熱路徑需要符號化。**

---

## 12. 訊號層備註

訊號要普適，**權重要因店而異**。同一訊號在不同店價值天差地遠：

- **天氣** —— 鳳凰城（夏天 45 度沒人出門）係數高、灣區幾乎為零。
  正確設計不是刪掉天氣，是讓每家店自己的歷史資料學出係數。
  **能誠實說「這個訊號對你無用」的系統，比什麼都說有用的系統可信得多。**
- **交通** —— 矽谷版的天氣，且要拆兩種：影響**客人來不來**（壅塞、事故、散場、停車場滿）
  和影響**員工到不到**（灣區員工通勤 45–90 分鐘，一場大塞車就是遲到與缺班）。
  第二種幾乎所有系統都漏掉，但它會直接破壞班表——排了 7 個來了 5 個，預測再準也沒用。
- **客戶回饋** —— 要從事後評價變成**可路由的領先指標**。抱怨群聚會早於營收下滑 2–4 週出現。

| 抱怨類型 | 指向的決策 |
|---|---|
| 等太久 | 尖峰人力不足 or 廚房產能上限 |
| 上菜順序亂 | 出單節奏設定（中餐分批上菜邏輯） |
| 菜做錯了 | modifier 出單問題 or 廚房語言落差 |
| 太貴／份量變小 | 定價與份量標準 |
| 不夠正宗 | 菜單與備料，不是服務問題 |
