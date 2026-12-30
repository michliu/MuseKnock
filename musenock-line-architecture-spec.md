# MuseKnock LINE 架構設計文件（v2 定版；v3 多 Muse 草案見第 16 節）

以 MuseKnock 為底座 fork，在其 inbound 之上新增「等待 Muse 回答並回傳 LINE」的回覆層、主動通知用的 MCP 發送工具、指令路由器與群組白名單，達成 LINE 與 Muse side chat 的雙向對話、群組連動與主動通知。本文件是實作規格：先讀第 0～2 節確認範圍與定版決策，再照第 13 節的檔案異動地圖與第 14 節的實作順序逐項完成，最後用第 15 節逐項驗收。

## 0. v2 修訂紀錄

v1 原文保存在 `musenock-line-architecture-spec.v1.md`。v2 依據實際閱讀上游原始碼（`Code-Hex/MuseKnock` @ `bd3e360`）與 `facebookincubator/muse-gadget-sdk` Linux 參考實作修訂。標示【待確認】的數值或做法是提案，確認後移除標記即成定版。

| # | 修訂 | 原因 |
|---|---|---|
| 1 | 一般回覆改由 Worker 訂閱 side chat、等待 Muse 回答完成後回傳 LINE（第 8.1 節）；MCP 發送工具只用於主動通知 | 上游只會送出、不讀回覆；SDK 的 `/chat/subscribe` 串流可讀取回答 |
| 2 | 圖片轉發改為定案可行，上限改為 2 MiB，經 `/chat/stream` 的 `items` 傳送 | SDK `send_image` 已證實協定支援 |
| 3 | Push 計數改為獨立的月份計數表，並新增 Push 佇列表 | v1 把全域月計數放在逐事件的 `delivery_state`，無法累加；達上限後的排隊無處存放 |
| 4 | 群組 Push 依群組人數計數 | LINE 對群組推播以成員數計算訊息則數 |
| 5 | 群組內指令攔截排在白名單與 `@Muse` 檢查之前 | v1 順序會讓 `/allow-group` 永遠執行不到 |
| 6 | 新增擁有者設定 `LINE_OWNER_USER_ID` | v1 反覆提到「擁有者」但未定義如何設定 |
| 7 | MCP 工具的 `to` 只允許擁有者與已許可群組 | v1 未限制，可對任意對象推播 |
| 8 | 尾標規則、Muse 轉交文字格式、主動通知的月份歸屬明確化 | v1 未定義 |
| 9 | Secrets 名稱對齊上游（`MCP_TOKEN`、`MCP_RECOVERY_TOKEN`） | v1 寫 `MCP_READ_TOKEN`，上游不存在 |
| 10 | 上游異動檔案改為 6 個；新增 Phase 0.5 協定驗證 | 圖片 `items`、回覆訂閱、多目的地都必須碰上游檔案 |
| 11 | MCP 工具的 `to` 改為選填，預設送擁有者；可填 `me`、群組標籤或 ID；新增唯讀工具 `list_line_targets` | Muse 不知道也不應持有 LINE ID |
| 12 | `line_allowed_groups` 新增 `label`；`/allow-group` 可指定標籤 | 讓 Muse 以名稱指定群組 |
| 13 | Push 計數以 LINE 回報的當月用量與自有計數取大者 | 群組計數方式、後台手動群發都以 LINE 的實際數字為準 |
| 14 | 新增 `/status` 指令、擁有者專用圖文選單、1 對 1 位置訊息轉交（Phase 6） | 狀態只能從 Worker 查；指令要記；Muse 無法得知使用者所在位置 |
| 15 | 群組使用頻率限制；官方帳號離開群組時自動清除該群組設定（Phase 7） | 許可群組的所有成員都能觸發 Muse；被移出的群組仍留在白名單與 `list_line_targets` |
| 16 | 回答引用原提問（`quoteToken`）：群組一律引用；1 對 1 只在延後送達時引用（Phase 8） | 群組訊息多時看不出 Muse 在回誰；延後送達的回答與原問題之間可能隔了其他訊息 |
| 17 | 群組中回覆官方帳號的訊息即視同 `@Muse`；群組觸發時附上最近的前文給 Muse（Phase 9）。放寬「不存對話全文」：已許可群組的文字訊息短期暫存 15 分鐘 | 不 `@` 就無法追問；Muse 看不到「上面說的」是什麼 |
| 18 | 已許可群組中的文件類檔案永久保存到 Cloudflare R2，記錄上傳者與時間；新增 `/files`、`/delfile`、MCP 工具 `list_line_files`、下載路由與 side chat 通知（Phase 10） | 群組裡的簡報、PDF、試算表會在 LINE 過期，事後找不到 |

v3 草案（2026-12-30，尚未實作；內容集中在第 16 節，確認後才動程式）：

| # | 修訂 | 原因 |
|---|---|---|
| 19 | 新增網頁聊天室（RWD），作為多 Muse 的操作介面；LINE 部分維持 v2 不變 | 擁有者不想在 LINE 裡操作多個 Muse，要一個類似聊天室的平台 |
| 20 | 多個 Muse 帳號：每個帳號一個 Durable Object，原本的 `personal` 當中樞 | 擁有者有 3 個分工不同、都屬於本人的 Muse 帳號 |
| 21 | 聊天室中以 `@名稱` 指派工作，各 Muse 同時作答、即時串流顯示 | 要能指定哪個 Muse 做事並看出是誰回報 |
| 22 | 共用記憶庫：只存擁有者明確要求記住的事項，所有 Muse 經 MCP 工具讀寫同一份 | 各帳號的記憶彼此不通 |
| 23 | 每個 Muse 帳號使用該帳號自己簽發的 SDK token，不共用 `MUSE_SDK_TOKEN` | Gadget SDK Token 條款：token 屬於個人，只能用於自己的 Muse 帳號 |
| 24 | Muse 之間委派工作 | 分工不同的 Muse 需要互相交辦子任務 |

## 1. 文件目的與使用方式

- 底座是上游 MuseKnock，不從零重寫。先 fork 上游，再在 fork 上新增本文件標示為「新增」的部分。
- 本文件未寫到的行為，沿用上游既有實作，不要自行改動上游邏輯。
- 與本文件衝突的臨時想法，以本文件的定版決策為準；要改定版，先改本文件再改程式。
- 完成判定只認第 15.2 節驗收清單逐項通過，不認「應該可以」。

給 Claude Code 的開工指令，可直接貼入專案根目錄的 `CLAUDE.md` 或對話開頭：

```text
Read musenock-line-architecture-spec.md in full before writing any code.
Fork MuseKnock as the base. Do not rewrite upstream modules listed as "reuse".
Implement only the modules, routes, tools and data model defined in this spec,
in the phase order of section 14. After each phase, run the matching checks
in section 15.2 and report which items pass.
```

## 2. 已定版決策

| 決策 | 定版內容 |
|---|---|
| Push 每月上限 | 自設上限 `PUSH_MONTHLY_CAP = 180`；LINE 台灣免費方案硬上限為每月 200 則，保留 20 則緩衝 |
| 群組圖片 | 一律不轉發。只有 1 對 1 且 2 MiB 內才轉給 Muse；群組圖片直接忽略 |
| 回覆路徑 | 一般回覆由 Worker 訂閱 side chat 等待 Muse 回答；MCP 發送工具只供主動通知 |
| 慢回答（2026-12-13 定版） | 回答 LINE 訊息不再改走 Push：快到 50 秒仍未完成時，用 replyToken 送「回答較長」通知與「取回回答」按鈕，完成的回答暫存，點按鈕時以新的 replyToken 免費送出（第 8.1 節） |

Push 達上限時的行為：停止 Push、主動通知排隊等下個月、Reply 不受影響照常運作，並在對應的 Muse side chat 留一筆「本月 Push 已滿」紀錄，不得靜默丟棄訊息。

其餘關鍵數字：Reply 判定門檻 50 秒、單則文字上限 5,000 字、單次回覆最多 5 則、圖片上限 2 MiB（2,097,152 bytes）、設定連結有效期 10 分鐘且一次性使用、等待 Muse 回答最長 300 秒。

## 3. 系統架構總覽

只有 Cloudflare Workers 同時接觸 LINE 與 Muse 兩端。LINE 的 token 只存在 Workers Secrets，Muse 端只透過 MCP 工具傳 `to` 與內容，不持有、也看不到任何 LINE 憑證。所有狀態集中在 Durable Objects，不另設外部資料庫。

```mermaid
flowchart LR
    U[LINE 使用者 / 群組] -->|Webhook| W[Cloudflare Workers<br/>Hono + TypeScript]
    W -->|驗簽 / 路由 / 指令攔截| DO[Durable Object / SQLite<br/>上游 inbox + 新增 LINE 表]
    DO -->|1. 訂閱 side chat<br/>2. POST /chat/stream 文字或圖片| M[Muse side chat]
    M -->|NDJSON 事件串流<br/>回答與 line-ui 區塊| DO
    M -->|MCP 工具呼叫<br/>僅主動通知| W
    DO -->|Reply ≤ 50 秒 / Push > 50 秒| L[LINE Messaging API]
    W -->|Push| L
    L --> U
```

技術堆疊沿用上游：Cloudflare Workers、Hono、TypeScript、Zod、`@modelcontextprotocol/sdk`、Durable Objects / SQLite、Workers Observability。接 Muse 的方式沿用上游做法，照 `facebookincubator/muse-gadget-sdk` 協定經 Muse Link（Noise over WebSocket）收發；不串接 Claude API，本架構的模型端就是 Muse。

## 4. 上游重用與新增範圍

### 4.1 直接沿用上游，不重寫

- Webhook 驗簽、LINE 事件解析、`unsend` 撤回處理、inbox 排隊與投遞、以 `webhookEventId` 去重
- MCP 伺服器骨架與 admin / read / recovery 角色分權
- 瀏覽器設定連結流程（密碼、一次性密碼、雙因素驗證）與 SDK token 自動更新
- Muse Link 連線、Noise 握手、side chat 存在檢查（`src/link/*`）
- 投遞斷路器 `CIRCUIT_BREAKER`
- side chat 註冊表（上游 `side_chats` 表與設定頁）
- 上游既有工具：`get_setup_status`、`list_sources`、`list_side_chats`、`get_delivery_status`、`get_delivery_breaker`、`rearm_delivery_breaker`，以及 admin 的 `create_settings_link`、`create_browser_setup_link`、`begin_muse_pairing`、`send_test_notification`

> [!NOTE]
> 上游的 side chat 訂閱只用於「檢查 side chat 是否存在」，連上即取消，不讀取任何回答。讀取 Muse 回答是本 fork 新增的功能（第 4.2 節）。

### 4.2 Fork 新增，上游沒有

- 回覆層：投遞前先訂閱 side chat，送出後組合 Muse 的回答事件，判定回答完成後交給發送層
- 發送層：保留並使用 `replyToken`、Reply / Push 判定、Push 月計數與佇列、長文切段、尾標
- 三個 MCP 主動通知工具：`send_line_message`、`send_line_cards`、`send_line_location`
- 指令路由器：五個斜線指令在 Worker 端攔截處理
- 群組支援：白名單、`@Muse` 觸發、每群組綁一個 side chat、發言者顯示名
- 多目的地：依 LINE 來源（使用者 / 群組）選擇 side chat，取代上游單一全域目的地
- 圖片轉發（僅 1 對 1）：`/chat/stream` 本體加入 `items`
- 豐富 UI 轉換：回答中的 `line-ui` 區塊轉 Flex Message、Location、Quick Reply
- Loading Animation 呼叫

> [!WARNING]
> 上游 `src/providers/line.ts` 的事件 schema 未包含 `replyToken`，未列欄位會在解析時被捨棄。上游也把整個事件 `JSON.stringify` 後當成通知文字。Phase 1 第一件事就是補上 `replyToken` 欄位，並改為輸出第 7.2 節的轉交格式。

## 5. 模組分工

| 模組 | 職責 | 關鍵技術 |
|---|---|---|
| LINE Webhook 入口 | 驗簽、立即回 200、解析事件、丟棄非目標事件 | Hono、Zod、HMAC-SHA256、`LINE_CHANNEL_SECRET` |
| 路由器 | 指令攔截、擁有者判定、群組白名單與 `@Muse` 判定、選擇目的地 side chat | `LINE_OWNER_USER_ID`、`bindings`、`allowed_groups` |
| Muse 連結層 | 送出文字與圖片、訂閱 side chat 讀回答、token 自動更新 | Muse Link、`/chat/stream`、`/chat/subscribe` |
| 回覆層 | 回答事件組合與完成判定、`line-ui` 抽取 | 移植 SDK `muse_turn.py` 的判定邏輯 |
| 發送層 | Reply 優先、逾時改 Push、長文切段、尾標、計數與佇列 | `LINE_CHANNEL_ACCESS_TOKEN`、Reply / Push API |
| 豐富 UI 層 | `line-ui` 區塊轉 Flex、Location、Quick Reply | 共用於回覆層與 MCP 工具 |
| 設定與維運 | side chat 註冊、設定頁、log 觀測 | 上游設定路由、Workers Observability |

## 6. 路由與外部 API

### 6.1 Worker 路由

| 路由 | 用途 | 規則 |
|---|---|---|
| `POST /v1/hooks/line` | LINE Webhook 入口 | 驗 `X-Line-Signature`；body 大小上限沿用上游；以 `webhookEventId` 去重；`unsend` 事件刪除已排隊的對應文字 |
| `POST /v1/hooks/custom` | 通用 webhook | 以 `HOOK_TOKEN` 做 Bearer 驗證 |
| `POST /mcp` | Muse 連接器 | 路徑必須帶 `/mcp` 後綴；admin 才能呼叫發送工具，read 只能查狀態 |
| `GET /v1/files/{token}` | 下載群組保存的檔案（Phase 10） | token 由 `/files` 或 `list_line_files` 產生，10 分鐘內有效、可重複下載；無效或過期一律回 404，不說明原因 |
| `GET/POST /v1/setup/*` | 瀏覽器設定 | 設定連結一次性使用、10 分鐘有效 |

### 6.2 LINE Messaging API

| 端點 | 用途 | 規則 |
|---|---|---|
| `POST https://api.line.me/v2/bot/message/reply` | 回覆訊息 | 免費；單次使用；一次最多 5 個 message 物件 |
| `POST https://api.line.me/v2/bot/message/push` | 主動推播 | 計費並計入月額度；`to` 為 userId、groupId 或 roomId |
| `POST https://api.line.me/v2/bot/chat/loading/start` | 輸入中動畫 | 僅 1 對 1；`loadingSeconds` 取 5 的倍數、最大 60 |
| `GET https://api-data.line.me/v2/bot/message/{id}/content` | 取回使用者圖片 | 僅 1 對 1；超過 2 MiB 不轉圖 |
| `GET https://api.line.me/v2/bot/group/{groupId}/member/{userId}` | 群組發言者顯示名 | 群組訊息轉給 Muse 前呼叫 |
| `GET https://api.line.me/v2/bot/group/{groupId}/members/count` | 群組人數 | 對群組 Push 前呼叫，估算本次計數（第 8.2 節） |
| `GET https://api.line.me/v2/bot/group/{groupId}/summary` | 群組名稱 | `/allow-group` 未指定標籤時，取群組名稱當預設標籤 |
| `GET https://api.line.me/v2/bot/message/quota/consumption` | 當月已計數則數 | 每次 Push 前呼叫（第 8.2 節）；查詢本身不計費 |

補充：LINE 官方規定 `replyToken` 須在收到 webhook 後一分鐘內使用且只能用一次。本架構的 50 秒是設計值，預留緩衝，程式與文件都不得寫成官方限制。各端點的細節（Content API 主機名、`loadingSeconds` 允許值、群組計數方式）實作前須以 LINE 官方文件再確認一次。

### 6.3 Muse 協定（Muse Link 上的 HTTP 請求）

| 請求 | 用途 | 規則 |
|---|---|---|
| `POST /chat/subscribe` `{"session_id"}` | 讀取該 side chat 的 NDJSON 事件串流 | 只保留 `type == "event"` 的行；單一事件上限 256 KiB |
| `POST /chat/stream` 文字 | 送出使用者訊息 | 本體 `{message, output_modality:"text", device_id, session_id}` |
| `POST /chat/stream` 圖片 | 送出圖片 | 本體加 `items: [{type:"text",text}, {type:"image",mime_type,data_base64}]`；有 `items` 時 Muse 只讀 `items`，文字必須另列一項；格式 JPEG / PNG / GIF / WebP；≤ 2 MiB |

回答事件：`delta.message_start`、`delta.text_append`、`delta.message_done`、`message.assistant`。完成判定照 SDK `linux/src/musegadget/muse_turn.py` 移植，不自行發明。

### 6.4 Phase 0.5 實測結果（2026-12-11）

以臨時端點 `POST /v1/dev/probe`（admin 限定）對真實 side chat 實測：

| 項目 | 結果 |
|---|---|
| 訂閱後送出文字 | 成功；簡單問題約 2.5 秒內完成回答 |
| 圖片 12 KB / 1.0 MB / 1.94 MB JPEG | 全部成功，Muse 正確描述圖片內容；> 64 KiB 的本體以 16 KiB 分段上傳可行 |
| 不送 keepalive 保持訂閱 | 最後一個事件後約 2 分鐘，連線被關閉（`Muse Link connection closed`） |
| 每 20 秒送一次 keepalive，保持 280 秒 | 連線持續到逾時，未中斷 |

據此定版的實作規則：

- **Keepalive**：Worker 無法送 WebSocket ping，改為每 20 秒在 control stream 送一個長度為 0 的控制訊息（4 個 0 位元組）。SDK 也把長度 0 的控制訊息當作 keepalive。
- **訂閱開頭的舊事件**：訂閱一建立就會收到既有狀態的快照（例如舊的 `task.status: completed`、`approvals.snapshot`）。這些必須忽略，否則會誤判回答已完成。
- **把回答對應到訊息**：`/chat/stream` 的回應本體帶有使用者訊息的 `message_id`，之後的 `message.user` 事件會帶同一個 id。只有在看到這個 `message.user` 之後出現的 assistant 訊息（`message_id` 以 `assistant-msg-` 開頭）才算回答。assistant 事件的 `reply_to_message_id` 是空字串，不能拿來對應；所以同一 side chat 必須逐則處理（第 8.1 節）。
- **回答文字**：依序串接 `delta.text_append` 的 `payload.text`；`delta.message_done` 不一定帶完整文字。
- **完成判定**：收到該 assistant 訊息的 `delta.message_done`，接著出現 `task.status` 為 `completed` / `failed` / `errored` / `cancelled`，再靜默 3 秒（`REPLY_QUIET_S`）即視為完成。
- **需要使用者核准的動作**：事件中出現 `approvals.snapshot`，表示 Muse 有些動作（例如對外連網）需要使用者在 Muse 中核准。回答可能停在等待核准，由 300 秒上限處理。

## 7. 進站流程：LINE 到 Muse

### 7.1 步驟

1. LINE 送出 webhook，Worker 先驗 `X-Line-Signature`；驗簽失敗回 401，不進佇列。
2. 驗簽通過立即回 200，其餘工作非同步執行。記下 `received_at`（epoch ms）與 `replyToken`。
3. **指令攔截（先於群組閘門）**：文字以 `/` 開頭，且 `source.userId == LINE_OWNER_USER_ID`，就交給指令路由器（第 9 節），結束。非擁有者的 `/` 訊息直接丟棄。
4. 來源判定：
   - 1 對 1：`source.userId` 必須等於 `LINE_OWNER_USER_ID`，否則忽略。
   - 群組 / 多人聊天：`allowed_groups` 有紀錄，且訊息提及 `@Muse` 或 `@Bot`，兩者都成立才繼續。提及判定優先用 LINE 事件的 `mention` 欄位，比對 bot 自身 userId；文字比對只作備援。
5. 群組文字訊息先呼叫 Group Member Profile API 取得發言者顯示名。
6. 圖片事件僅限 1 對 1。群組圖片直接忽略，不呼叫 Content API、不轉 Muse、不顯示 Loading Animation。
   位置訊息（`message.type = location`）同樣僅限 1 對 1，轉成文字交給 Muse（格式見第 7.2 節）；群組位置訊息忽略。
7. 1 對 1 先呼叫 Loading Animation（`loadingSeconds = 60`），再排入 inbox。目的地查 `bindings`，查不到時用 `is_default = 1` 的 side chat。

### 7.2 轉交給 Muse 的文字格式

```text
[LINE 1對1] 
{使用者原文}
```

```text
[LINE 群組「{群組標籤}」] {發言者顯示名}：
{使用者原文}
```

有前文時（第 7.4 節），前文放在提問之前：

```text
[LINE 群組「{群組標籤}」最近的對話，供參考]
{發言者顯示名}：{內容}
…
---
[LINE 群組「{群組標籤}」] {發言者顯示名}：
{使用者原文}
```

1 對 1 位置訊息（`title`、`address` 為 LINE 選填欄位，沒有就省略該行）：

```text
[LINE 1對1] 使用者分享了位置
名稱：{title}
地址：{address}
座標：{latitude}, {longitude}
```

- 不再轉交原始事件 JSON。
- 不附回覆指示，Muse 直接用一般文字回答即可；回答由 Worker 讀取並送回 LINE。
- 第一次綁定新的 side chat 時，Worker 另送一則說明訊息，告訴 Muse 可在回答中使用 `line-ui` 區塊（格式見第 8.4 節）。

### 7.3 圖片

- 投遞時才向 Content API 取圖，不在 Durable Object 中保存圖片本體。
- 回應的 `Content-Length` 或實際讀取位元組數超過 2,097,152：不轉圖，改送文字「[LINE 1對1] 使用者傳了一張超過 2 MiB 的圖片，未轉交。」
- MIME 不在 JPEG / PNG / GIF / WebP 內：同樣改送文字說明。
- 圖片附帶的文字項目固定為「[LINE 1對1] 使用者傳了一張圖片」。

### 7.4 群組實作方式（Phase 4）

- `@Muse` 判定以 LINE 事件的 `message.mention.mentionees[].isSelf === true` 為準，不比對顯示名稱；轉交前會把提及官方帳號的那段文字移除。`@All` 不算提及。
- Worker 先在 webhook 端做提及判定，再向 Inbox Durable Object 查白名單；兩道閘門都通過才進佇列。投遞前會再查一次白名單，`/disallow-group` 後已排隊的訊息也不會送進 Muse。
- 轉交格式：`[LINE 群組「<標籤>」] <發言者顯示名>：<內容>`。Group Member Profile API 查不到（例如成員未同意提供個資）時，顯示名用「群組成員」，訊息照常轉交。
- 群組不顯示 Loading Animation；圖片與其他非文字訊息直接忽略，不呼叫 Content API。
- 群組預設送到上游選定的 active side chat；在群組內執行 `/chat` 可綁定該群組專屬的 side chat。
- `room`（多人聊天室）不在範圍內，一律忽略。
- **頻率限制（Phase 7，定版值）**：通過白名單與提及檢查的群組訊息，再依 60 秒滑動視窗計數：同一群組最多 8 則、同一成員最多 3 則。擁有者不受限制，也不計入。超過的訊息直接忽略，不回應、不轉給 Muse，只記一筆不含內容與 ID 的 log。被擋的訊息不計入次數。計數存在 `line_group_hits`，只存群組 ID、成員 ID 與時間，超過視窗即刪除。指令與「取回回答」不受此限制。
- **回覆即觸發（Phase 9）**：在群組中「回覆」官方帳號送出的訊息（事件帶 `message.quotedMessageId`），視同 `@Muse`，同樣要先通過白名單與頻率限制。官方帳號在群組送出的訊息 ID 取自 Reply / Push API 回應的 `sentMessages[].id`，以字串解析（數值超過 JavaScript 安全整數），存在 `line_bot_messages`，保留 7 天。
- **前文（Phase 9，定版值）**：已許可群組中的文字訊息（指令與「取回回答」除外，提及官方帳號的那段文字先移除）每則截斷至 500 字，存入 `line_group_context`，保留 15 分鐘。有人觸發 Muse 時，取同群組在這則之前、15 分鐘內最近 15 則，附在轉交文字前面（格式見第 7.2 節）；發言者顯示名在轉交時才查詢，不存。官方帳號自己的回答不存，Muse 已在 side chat 看過。未許可群組的訊息一律不存。`/disallow-group` 與離開群組時立即刪除該群組全部前文與訊息 ID。
- **離開群組（Phase 7）**：收到 `leave` 事件（官方帳號被移出或群組解散）時，自動清除該群組的白名單紀錄、side chat 綁定、待取回回答、排隊中的主動通知與頻率計數；已在佇列中的訊息因投遞前會再查白名單，也不會送進 Muse。之後若再被邀回，須重新 `/allow-group`。

### 7.5 群組檔案保存（Phase 10，定版）

- **範圍**：只保存已許可群組中 `message.type = file` 的檔案；未許可群組與 1 對 1 的檔案不處理。檔案訊息不觸發 Muse，也不受頻率限制。
- **類型**：副檔名為 `pdf`、`ppt`、`pptx`、`xls`、`xlsx`、`doc`、`docx`、`csv` 才保存（不分大小寫）；其他類型只記錄檔名、上傳者與時間，狀態為「未保存」。超過 100 MB 也只記錄。
- **時機**：LINE 不保證檔案內容保留多久，收到事件後立刻由 Inbox Durable Object 經 Content API 下載並串流寫入 R2，不等使用者要求。下載失敗時狀態留在「保存中」，之後每次收到群組檔案或執行 `/files` 時重試，最多 5 次，仍失敗即標為「保存失敗」。
- **存放**：R2 bucket `museknock-line-files`（binding `LINE_FILES`），物件鍵 `groups/{groupId}/{YYYY-MM}/{messageId}-{安全化檔名}`，`Content-Type` 取 LINE 回應的值。永久保存，只有 `/delfile` 會刪除。物件另帶 custom metadata：`group`、`uploader`、`fileName`（皆為 URI 編碼的 UTF-8）與 `uploadedAt`（ISO 8601），不靠資料庫也能辨認來源。未設定 `LINE_FILES` 時檔案一律只記錄。
- **紀錄**：`line_files` 記錄群組 ID 與收到當時的群組標籤（之後群組被取消許可或移出仍可辨認；群組改名後顯示新標籤）、LINE 訊息 ID、上傳者 userId 與當時的顯示名、檔名、大小、收到時間（Asia/Taipei 顯示）、狀態與 R2 鍵。上傳者顯示名在收到時查一次並保存，查不到用「群組成員」。
- **前文**：群組前文（第 7.4 節）加一行 `{上傳者}：[檔案] {檔名}`，讓 Muse 知道群組剛傳了什麼。
- **side chat 通知**：每個檔案事件都在該群組綁定的 side chat 留一筆紀錄，例如 `[MuseKnock] LINE 群組「家人」：小明 於 12/14 10:23 上傳「報告.pptx」（2.3 MB），已保存。輸入 /files 取得下載連結。此訊息僅為紀錄，不需回覆。` 通知經同一個投遞佇列送出（信封標記為紀錄），只送出、不等待 Muse 回答，避免干擾正在等待中的回答。
- **下載**：`/files` 與 `list_line_files` 為每個已保存的檔案產生隨機 token（只存 SHA-256），10 分鐘內有效；`GET /v1/files/{token}` 由 Worker 直接從 R2 串流，以原檔名下載。
- **刪除**：`/disallow-group` 與離開群組都不刪除已保存的檔案（永久保存為定版決策）；只有 `/delfile` 會刪。
- **隱私**：這會永久保存群組成員上傳的檔案。擁有者應告知群組成員。

## 8. 出站流程：Muse 到 LINE

### 8.1 回覆層：等待 Muse 回答

每一則轉交給 Muse 的訊息，投遞時依序：

1. 開啟 Muse Link，對目的地 side chat 發出 `/chat/subscribe`，確認訂閱已被接受。
2. 送出 `/chat/stream`（文字或圖片）。
3. 讀取事件串流，依 `muse_turn.py` 規則組合回答；回答完成後關閉連線。
4. 最長等待 300 秒。逾時仍未完成：已收到的部分照送，最後一則註明「（回答未完成）」；完全沒收到則不送任何東西，只記 log。
5. 在 50 秒內完成，且 `replyToken` 未使用：走 Reply，尾標 `[Reply]`。
6. 到 `received_at` + 45 秒（Reply 門檻減 5 秒緩衝）仍未完成：
   - 立即用 `replyToken` 回「回答較長，完成後點「取回回答」即可取回。」，附 Quick Reply 按鈕「取回回答」，不加尾標。
   - 回答完成後存入 `line_pending_answers`，**不 Push**。逾 300 秒則存已收到的部分並註明「（回答未完成）」；完全沒有回答時存「（Muse 沒有產生回答）」。
7. 通知送不出去（例如 replyToken 已過期，常見於訊息在上游佇列排隊太久）時，退回舊規則：改走 Push，尾標 `[Push N/180]`，計數與上限照第 8.2 節。

#### 取回回答

- 文字完全等於「取回回答」（忽略前後空白）的訊息在 Worker 攔截，不送進 Muse。1 對 1 限擁有者；群組限已許可的群組，任何成員都可以點，因為回答屬於整個群組。
- 有完成的回答：用這則訊息的 replyToken 送出最舊的一筆，尾標 `[Reply]`；還有其他待取回的回答時，最後一則再附「取回回答」按鈕。送出後刪除該筆。
- 只有還在寫的回答：回「還在寫，請稍後再點一次。」並附按鈕。
- 沒有任何待取回的回答：1 對 1 回「目前沒有待取回的回答。」；群組不回應，避免成員隨口打出這幾個字時產生雜訊。
- 待取回的回答保留 24 小時後清除；side chat 內仍有完整回答可查。
- 只有點按鈕或打出「取回回答」才會取回；傳其他訊息照常轉給 Muse，不會觸發取回，避免新問題的 replyToken 被舊回答用掉。

同一 side chat 的回答以訂閱開始後的第一個 assistant 回答為準。

實作方式：訊息送進 Muse、收到確認後，立即把上游佇列的事件標為已送達，再於同一次 Durable Object alarm 內繼續等待回答。這樣不會觸發上游 2 分鐘的投遞逾時，也不會重送。代價與上游限制：

- 等待回答期間，其他 LINE 訊息排隊，逐則處理。
- 上游全域每分鐘最多投遞 3 則，每個來源每分鐘最多收 10 則；超過的訊息延後投遞，可能因此超過 50 秒而改走 Push。同一來源有多則訊息排隊時，依上游 inbox 順序逐則處理，前一則回答完成才送下一則，避免回答對錯訊息。

> [!NOTE]
> Phase 0.5 已實測：加上 keepalive 後，連線可維持 280 秒以上（第 6.4 節）。正式版在 Durable Object 的 alarm 內執行；alarm 的執行時間上限遠高於 300 秒，但仍須在 Phase 2 以正式路徑再驗證一次。

### 8.2 Push 計數、上限與佇列

- 自有計數存在 `line_push_counter` 表，以 Asia/Taipei 的自然月（`YYYY-MM`）為鍵。跨月時查無該月紀錄即視為 0，不另開排程。
- 月份以**實際送出 Push 的時間**判定，回覆與主動通知都一樣。
- 每次 Push 前呼叫 LINE 的 quota consumption API 取得 `totalUsage`，`used = max(自有計數, totalUsage)`。查詢失敗時只用自有計數，並記 log。
- 本次增量的估算：對使用者為 1；對群組為成員數（members/count API），查不到時以 1 計。實際計法以 LINE 回報的 `totalUsage` 為準，下一次 Push 前會自動校正。
- 送出成功後，自有計數設為 `used + 增量`，尾標的 `N` 用這個值。
- 送出前檢查 `used + 增量 ≤ 180`，不成立就不送：
  - 回覆情境：在對應 side chat 留一筆「本月 Push 已滿，此回答未送達 LINE」，原文不重送。
  - 主動通知：寫入 `push_queue`，下個月第一次觸發計數檢查時依序補送。同時在 side chat 留一筆「本月 Push 已滿，已排入下月佇列」。
- Reply 不計數，不受上限影響。
- 200 則是 LINE 台灣免費方案的硬上限，只作背景知識；程式只判斷自設的 180。

### 8.3 長文切段與尾標

- 單則上限 5,000 字（以 UTF-16 code unit 計，與 LINE 一致），尾標也算在內。
- 超過即切段，一次最多 5 個 message 物件。第 6 則起直接截斷，並在第 5 則結尾註明「（內容過長，未送完）」。
- 切段優先在段落邊界，其次換行邊界；不得切斷 `line-ui` 區塊與 URL。
- 尾標只加在最後一個文字 message 的結尾，前面空一行。最後一個 message 不是文字（Flex、Location）時，另加一個只含尾標的文字 message；這則也算在 5 則上限內，已滿 5 則就把尾標併入最後一個文字 message。
- 主動通知的 Push 同樣加尾標。

### 8.4 豐富 UI 轉換

Muse 回答中以下列格式標記豐富 UI：

````text
```line-ui
{"type":"cards","cards":[...]}
```
````

`type` 可為 `cards`、`location`、`quickReply`，欄位與第 10 節的工具參數相同（不含 `to`）。回覆層抽出區塊、轉成 Flex / Location / Quick Reply，其餘文字照第 8.3 節處理；區塊 JSON 解析失敗時，整段當純文字送出。轉換後的訊息同樣受 Reply / Push 判定約束。

### 8.5 Phase 5 實作方式

- `line-ui` 說明：不另送一則訊息，而是在某個 side chat **第一次投遞 LINE 訊息時**，把說明附在轉交文字前面一起送出，避免 Muse 對說明本身的回答混進 LINE 回覆。已送過說明的 side chat 記在 `line_guided_chats`（第 11 節第 6 張表）；送出失敗時移除紀錄，下次再附。
- 回答中有效的 `line-ui` 區塊轉成 Flex / Location，排在文字之後；`quickReply` 掛在最後一則。超過 5 則時保留文字至少 1 則，多出的豐富訊息捨棄。
- 尾標另成一則文字時，Quick Reply 移到這則尾標訊息上，因為 LINE 只顯示最後一則的 Quick Reply。
- 卡片限制：1–10 張；每張按鈕最多 4 個、標籤 20 字內；`imageUrl` 必須是 https；`uri` 按鈕只接受 http(s)、`tel:`、`line://`；`message` 按鈕文字 300 字內。
- 圖片：除第 7.3 節的超過 2 MiB 說明外，格式不支援時送「使用者傳了一張格式不支援的圖片，未轉交」，向 LINE 取圖失敗時送「使用者傳了一張圖片，但無法從 LINE 取得，未轉交」。

### 8.6 引用原提問（Phase 8）

- LINE 的文字訊息事件帶有 `message.quoteToken`。雙向模式下 Worker 收下後存進投遞信封（超過 512 字元或含非 ASCII 可見字元的值直接忽略），不轉給 Muse；未設擁有者的上游模式與 `replyToken` 一樣從轉出的事件中移除。
- **群組**：回答一律引用提問的那則訊息；「回答較長」通知也引用，讓群組知道是哪個問題還在寫。
- **1 對 1**：只有延後送達的回答引用，也就是經「取回回答」取回，或超過 Reply 視窗改走 Push 的回答。即時 Reply 不引用。
- 引用放在第一則可引用的訊息上（LINE 只允許 `text`、`textV2`、`sticker` 帶 `quoteToken`）；全部是卡片或地點時不引用。
- LINE 以 400 拒絕引用時，拿掉引用重送一次，不讓整則回答失敗，也不因此改走 Push。Push 重送時換新的 `X-Line-Retry-Key`。
- 不在回答中 `@` 提問的人：textV2 的提及需要把回答中的 `{`、`}` 全部轉義，風險高於效益。

## 9. 指令

指令在 Worker 端攔截，不送進 Muse，全部僅擁有者可用，一律走免費 Reply。攔截時機在群組白名單與 `@Muse` 檢查之前（第 7.1 節步驟 3；實作見第 7.4 節），所以在未許可的群組中也能使用。

| 指令 | 行為 |
|---|---|
| `/chat` | 列出已註冊的 side chat，附 Quick Reply 一鍵切換 |
| `/chat <編號／標籤／URL>` | 切換「目前所在聊天」綁定的 side chat；給 URL 時先以上游驗證流程確認 side chat 存在再註冊 |
| `/allow-group [標籤]` | 許可目前所在群組，寫入 `line_allowed_groups`；未給標籤時用群組名稱。標籤與其他群組重複時拒絕並請擁有者換名。在 1 對 1 中使用則回覆「請在群組中使用」 |
| `/disallow-group` | 移除目前所在群組的白名單紀錄，立即生效 |
| `/files [關鍵字]` | 列出保存的群組檔案（第 7.5 節）：在群組中只列該群組，在 1 對 1 列所有群組；每筆顯示群組、上傳者、時間；最多 10 筆，新到舊；附 10 分鐘有效的下載連結 |
| `/delfile <編號>` | 刪除一個保存的檔案（R2 物件與紀錄），編號見 `/files` 的 `#` |
| `/status` | 回覆狀態：本月 Push 用量（自有計數與 LINE 回報值）、目前聊天綁定的 side chat、此聊天待取回的回答數、排隊中的主動通知數、斷路器狀態。查 LINE 用量失敗時該欄顯示「查詢失敗」，其餘照常 |
| `/help` | 回覆指令一覽 |
| `取回回答`（不加斜線） | 取回暫存的慢回答，規則見第 8.1 節；群組中任何成員可用 |

非擁有者送出任何指令一律忽略，不回覆、不報錯。

圖文選單（Phase 6）：

- 2500×843 單列四格，依序為「取回回答」「切換對話」「狀態」「說明」（版面為 `scripts/assets/line-richmenu.html`，紫色漸層風格；以 `scripts/line-richmenu-image.py` 用 headless Chrome 輸出 `scripts/assets/line-richmenu.png`），動作是 message action，分別送出 `取回回答`、`/chat`、`/status`、`/help`，因此沿用既有的指令與取回路徑，Worker 不需處理 postback。
- 只連結給擁有者（`POST /v2/bot/user/{LINE_OWNER_USER_ID}/richmenu/{richMenuId}`），不設為全體預設，其他好友看不到。圖文選單只在 1 對 1 顯示。
- 由本機腳本 `scripts/line-richmenu.ts` 建立：產生選單物件、上傳圖片（PNG，1 MB 內）、連結擁有者，並刪除先前由此腳本建立的舊選單。腳本從 `.dev.vars` 讀 token，不進 Worker。

實作方式：

- 指令在 webhook 處理中交給 Inbox Durable Object 執行，直接以 Reply API 回應；指令回覆不加尾標，也不進上游佇列。
- 綁定存在 `line_bindings`（以 side chat 的 session id 記錄），在投遞時才套用；沒有綁定的聊天使用上游設定頁選定的 active side chat。上游 `side_chats` 表不修改。
- `/chat <URL>` 從網址中取出 side chat 的 UUID，經上游驗證流程確認存在後，以 `chat-` 加 UUID 前 8 碼為名稱註冊；已註冊過的 session 直接沿用原名稱。

## 10. MCP 工具（主動通知）

主動通知是反方向流程：Muse 在 side chat 中呼叫下列工具。三個工具皆為 admin 角色限定，read 角色呼叫應被拒絕。工具一律走 Push，計數與上限照第 8.2 節。

`to` 的解析（三個工具共用）：

| `to` | 解析結果 |
|---|---|
| 省略或 `me` | `LINE_OWNER_USER_ID` |
| 群組標籤（如 `家人`） | `line_allowed_groups` 中標籤相同的 groupId，比對時忽略大小寫與前後空白 |
| `U…` / `C…` / `R…` ID | 原值，但必須是擁有者或已許可的群組 |

解析不到或不在白名單一律拒絕，錯誤訊息不透露白名單內容。Muse 不需要、也不應該知道任何 LINE ID。

### 10.0 `list_line_targets`

唯讀工具，read 與 admin 角色皆可呼叫。回傳可送達的對象：`[{ to: 'me', type: 'user' }, { to: '家人', type: 'group' }, …]`，不含任何 LINE ID。

### 10.1 `send_line_message`

```ts
{
  to?: string,         // 省略 = me；或群組標籤、ID（見上表）
  text: string,        // 1–5000 字；超過由發送層切段
  quickReply?: { label: string, text: string }[]   // 最多 13 項
}
```

### 10.2 `send_line_cards`

```ts
{
  to?: string,
  cards: {             // 1–10 張；多於 1 張時轉成 carousel
    title: string,
    description?: string,
    imageUrl?: string, // 必須是 https
    actions: { type: 'message' | 'uri', label: string, value: string }[]
  }[],
  quickReply?: { label: string, text: string }[]
}
```

（v1 把 `quickReply` 放在每張卡片內，但 LINE 的 Quick Reply 屬於整個 message，v2 改到最外層。）

### 10.3 `send_line_location`

```ts
{
  to?: string,
  title: string,
  address: string,
  latitude: number,
  longitude: number
}
```

### 10.3a `list_line_files`（Phase 10）

admin 限定。列出保存的群組檔案，新到舊：

```ts
{
  group?: string,   // 群組標籤；省略為全部群組
  query?: string,   // 檔名關鍵字
  limit?: number    // 1–20，預設 10
}
```

回傳每筆的編號、群組標籤、檔名、大小、上傳者顯示名、時間、狀態，已保存者附 10 分鐘有效的下載連結。不回傳任何 LINE ID。

### 10.4 發送函式

回覆層與 MCP 工具共用 `src/line/send.ts`：輸入「收件人、message 物件陣列、可選的 replyToken 與 received_at」，內部完成切段、尾標、Reply / Push 判定、計數與佇列，不得有繞過計數器的發送路徑。

## 11. 資料模型

狀態存放在上游同一個 Durable Object 的 SQLite。上游既有表（`events`、`side_chats` 等）不改結構；本 fork 新增下列十二張表（`line_files` 與 `line_file_links` 於 Phase 10 加入；`line_guided_chats` 於 Phase 5、`line_pending_answers` 於 2026-12-13 慢回答修訂、`line_group_hits` 於 Phase 7、`line_bot_messages` 與 `line_group_context` 於 Phase 9 加入）。不存圖片本體。對話文字只有兩種短期暫存：待取回的回答（24 小時），以及已許可群組的前文（15 分鐘，第 7.4 節）；其餘一律不存。

```sql
CREATE TABLE line_bindings (
  line_id      TEXT PRIMARY KEY,  -- U… / C… / R…
  line_type    TEXT NOT NULL,     -- user / group / room
  side_chat_id TEXT NOT NULL,     -- 對應上游 side_chats 的 session id
  label        TEXT,
  is_default   INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE line_allowed_groups (
  group_id   TEXT PRIMARY KEY,
  label      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  allowed_by TEXT NOT NULL,
  allowed_at INTEGER NOT NULL     -- epoch ms
);

CREATE TABLE line_delivery_state (
  webhook_event_id TEXT PRIMARY KEY,
  line_id          TEXT NOT NULL,  -- 回覆對象
  reply_token      TEXT,
  received_at      INTEGER NOT NULL,
  reply_used       INTEGER NOT NULL DEFAULT 0,
  finished_at      INTEGER,
  outcome          TEXT            -- reply / push / cap_reached / timeout / no_answer
);

CREATE TABLE line_push_counter (
  month   TEXT PRIMARY KEY,        -- 'YYYY-MM'，Asia/Taipei
  used    INTEGER NOT NULL DEFAULT 0,
  last_push_at INTEGER
);

CREATE TABLE line_push_queue (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  line_id    TEXT NOT NULL,
  messages   TEXT NOT NULL,        -- 已轉換好的 LINE message 物件 JSON
  queued_at  INTEGER NOT NULL
);

CREATE TABLE line_pending_answers ( -- 待「取回回答」的回答（第 8.1 節），保留 24 小時
  webhook_event_id TEXT PRIMARY KEY,
  line_id          TEXT NOT NULL,
  messages         TEXT,             -- 已轉換好的 LINE message 物件 JSON；NULL 表示 Muse 還在寫
  created_at       INTEGER NOT NULL,
  ready_at         INTEGER
);

CREATE TABLE line_guided_chats (    -- 已收過 line-ui 說明的 side chat（第 8.5 節）
  side_chat_id TEXT PRIMARY KEY,
  guided_at    INTEGER NOT NULL
);

CREATE TABLE line_bot_messages (    -- 官方帳號在群組送出的訊息 ID（第 7.4 節），保留 7 天
  message_id TEXT PRIMARY KEY,      -- LINE 回傳的數字 ID 超過 2^53，一律以字串保存
  group_id   TEXT NOT NULL,
  sent_at    INTEGER NOT NULL
);

CREATE TABLE line_group_context (   -- 已許可群組的前文（第 7.4 節），保留 15 分鐘
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id   TEXT NOT NULL,
  user_id    TEXT NOT NULL,         -- 查不到發言者時為空字串
  message_id TEXT NOT NULL,
  text       TEXT NOT NULL,         -- 截斷至 500 字
  at         INTEGER NOT NULL
);

CREATE TABLE line_files (           -- 群組檔案紀錄（第 7.5 節），永久保存，/delfile 刪除
  id            INTEGER PRIMARY KEY AUTOINCREMENT,  -- /files 顯示的編號
  group_id      TEXT NOT NULL,
  group_label   TEXT,               -- 收到當時的群組標籤；顯示時優先用目前標籤
  message_id    TEXT NOT NULL UNIQUE,
  user_id       TEXT NOT NULL,
  uploader      TEXT NOT NULL,      -- 收到當時的顯示名
  file_name     TEXT NOT NULL,
  file_size     INTEGER NOT NULL,
  content_type  TEXT,
  received_at   INTEGER NOT NULL,
  status        TEXT NOT NULL,      -- pending / saved / skipped / failed
  reason        TEXT,               -- skipped 或 failed 的原因
  attempts      INTEGER NOT NULL DEFAULT 0,
  r2_key        TEXT
);

CREATE TABLE line_file_links (      -- 下載連結（第 7.5 節），10 分鐘有效
  token_hash TEXT PRIMARY KEY,      -- token 的 SHA-256
  file_id    INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE line_group_hits (      -- 群組頻率限制計數（第 7.4 節），只保留 60 秒內的紀錄
  group_id TEXT NOT NULL,
  user_id  TEXT NOT NULL,           -- 查不到發言者時為空字串
  at       INTEGER NOT NULL
);
```

`line_delivery_state` 保留 7 天後清除，與上游撤回紀錄的保留期一致。表名加 `line_` 前綴，避免與上游表衝突。

## 12. 設定、安全與上限

### 12.1 Secrets 與變數

只放 Cloudflare Workers Secrets，不寫入程式碼、對話或 repo：

| 名稱 | 種類 | 用途 |
|---|---|---|
| `LINE_CHANNEL_SECRET` | Secret | Webhook 驗簽（上游已有） |
| `LINE_CHANNEL_ACCESS_TOKEN` | Secret | Reply / Push / Content / Profile API（fork 新增） |
| `LINE_FILES` | R2 binding | 群組檔案保存（Phase 10），bucket `museknock-line-files`。未設定時檔案只記錄不保存 |
| `LINE_OWNER_USER_ID` | 變數 | 擁有者的 LINE userId（fork 新增）。未設定時 LINE 維持上游行為：事件以 JSON 通知轉進 side chat、不回覆 |
| `LINE_REPLY_WINDOW_MS` | 變數（僅測試用） | 只能把 50 秒的 Reply 門檻調小（1,000～50,000），用來在驗收時強制走 Push；正式運作時不設定 |
| `MUSE_SDK_TOKEN` | Secret | Muse gadget 協定連線 |
| `MCP_ADMIN_TOKEN` | Secret | MCP admin 角色 |
| `MCP_TOKEN` | Secret | MCP read 角色，僅查詢（上游名稱） |
| `MCP_RECOVERY_TOKEN` | Secret | 斷路器重設，放在 Muse 以外 |
| `HOOK_TOKEN` | Secret | `/v1/hooks/custom` |
| `CREDENTIAL_ENCRYPTION_KEY` | Secret | 設定流程的憑證加密 |

不同角色使用不同 token，不得共用。擁有者判定在路由層完成，不依賴 Muse 端的提示詞。

### 12.2 斷路器與連結安全

- 沿用上游 `CIRCUIT_BREAKER`。回覆層送到 LINE 的每一次嘗試，也計入同一來源（`line`）的預算。
- 設定連結一次性、10 分鐘過期，不得外流。
- Webhook 驗簽失敗、MCP 角色不符、非擁有者指令、`to` 不在白名單，都只拒絕、不回應細節。

## 13. 檔案異動地圖

上游要改的檔案：

| 檔案 | 異動 |
|---|---|
| `src/inbox.ts`（`MuseBindings`） | 併入 `LineBindings`：`LINE_CHANNEL_ACCESS_TOKEN`、`LINE_OWNER_USER_ID`；`WorkerEnv` 經由它取得，`src/webhook.ts` 不必修改 |
| `src/providers/line.ts` | schema 加 `replyToken`、`mention`；輸出改交給 `src/line/inbound.ts` 決定是否排入與轉交內容 |
| `src/link/chat.ts` | 匯出 `openChannel` 等既有內部函式；`sendOverLink` 接受可選的 `items` |
| `src/inbox.ts` | 投遞時依事件帶的目的地 side chat 送出；LINE 事件改走回覆層 |
| `src/mcp.ts` | admin 區塊註冊三個 `send_line_*` 工具；工具轉呼叫 Inbox Durable Object 的方法 |

發送一律在 Inbox Durable Object 內執行，讓 Push 計數與佇列和發送在同一處、不會有繞過計數器的路徑；因此 `handleMcp` 不需要 `env` 參數，`src/index.ts` 的 `/mcp` 路由不必修改。LINE 錯誤在 Durable Object 內轉成回傳值，因為錯誤型別跨 RPC 後無法以 `instanceof` 判斷。

上游檔案只做「接線」層級的改動，新邏輯放在新模組：

| 新檔案 | 職責 |
|---|---|
| `src/line/inbound.ts` | 第 7 節路由：指令攔截、擁有者與群組閘門、轉交文字組裝 |
| `src/line/reply.ts` | 第 8.1 節：訂閱、送出、等待回答 |
| `src/line/turn.ts` | `muse_turn.py` 的 TypeScript 移植 |
| `src/line/send.ts` | 切段、尾標、Reply / Push 判定、計數、佇列 |
| `src/line/ui.ts` | `line-ui` 解析與 Flex / Location / Quick Reply 轉換 |
| `src/line/commands.ts` | 斜線指令（含 `/status`） |
| `src/line/groups.ts` | 白名單、顯示名、成員數、per-group 綁定 |
| `src/line/api.ts` | LINE Messaging API 的薄封裝 |
| `src/line/state.ts` | 第 11 節各表與存取；上游 `src/store.ts` 不修改 |
| `scripts/line-richmenu.ts` | 本機腳本：建立擁有者專用圖文選單（第 9 節） |

## 14. 實作順序

| Phase | 工作 | 完成條件 |
|---|---|---|
| 0. Fork 與部署骨架 | Fork 上游、設 Secrets、部署未改版的 Worker、綁一個 side chat | 上游 inbound 原樣跑通：LINE 傳訊能在 side chat 收到 |
| 0.5 協定驗證 ✅ | 在 Worker 上做最小原型：送一張圖到測試 side chat；訂閱並讀回答直到完成；量測 Durable Object 維持 300 秒連線的行為 | 圖片能讓 Muse 看到並回答；Worker 能讀回完整回答文字 |
| 1. Outbound 基礎 | `replyToken`、`LINE_CHANNEL_ACCESS_TOKEN`、`src/line/api.ts`、`send.ts` 最小版；先用 curl 打 Push API 驗證 token | curl Push 成功；`send_line_message` 能送達擁有者 |
| 2. 回覆層 | `reply.ts`、`turn.ts`、50 秒判定、尾標、切段、計數、佇列、轉交格式 | 1 對 1 文字來回尾標 `[Reply]`；人為延遲 55 秒改走 Push 且尾標正確 |
| 3. 指令路由器 | 五個指令、Quick Reply 切換、白名單寫入 | `/chat` 切換後下一則訊息進新 side chat |
| 4. 群組支援 | 雙閘門、顯示名、per-group 綁定、群組圖片忽略、群組 Push 依人數計數 | 未許可群組 `@Muse` 不回；許可群組未 `@` 不回 |
| 5. 豐富 UI 與圖片 | `line-ui` 轉換、`send_line_cards`、`send_line_location`、1 對 1 圖片轉發 | 卡片與 Location 在 50 秒內走 Reply 正確顯示；圖片能得到回答 |
| 6. 狀態、選單與位置 | `/status`、`scripts/line-richmenu.ts`、1 對 1 位置訊息轉交 | `/status` 數字正確；選單四格可用；分享位置後 Muse 能依位置回答 |
| 7. 群組強化 | 群組頻率限制、`leave` 事件清除群組設定 | 成員連續提及超過上限時不回；移出官方帳號後 `list_line_targets` 不再列出該群組 |
| 8. 引用原提問 | `quoteToken` 收存、群組回答與延後回答引用、引用被拒時重送 | 群組回答顯示引用的提問；1 對 1 取回的回答引用原問題 |
| 9. 群組回覆觸發與前文 | `line_bot_messages`、`line_group_context`、`quotedMessageId` 判定、前文附加 | 回覆官方帳號訊息不 `@` 也會回答；問「上面那個」時 Muse 能依前文回答 |
| 10. 群組檔案保存 | R2 bucket、`line_files`、下載路由、`/files`、`/delfile`、`list_line_files`、side chat 通知 | 群組傳 pptx／pdf／xlsx 後能用 `/files` 下載，紀錄上傳者與時間 |
| 11～14. 網頁聊天室、多 Muse、共用記憶、委派（v3；Phase 11 已實作） | 見第 16.10 節 | 見第 16.12 節 |

## 15. 部署與驗收

### 15.1 部署順序

1. Fork MuseKnock，依第 14 節完成各 Phase。
2. 設定全部 Secrets 與變數（第 12.1 節）。
3. 部署 Worker。
4. 在 Muse 新增自訂連接器，URL 為 Worker 網址加 `/mcp`，使用 admin token。
5. 用瀏覽器設定連結綁定 side chat。
6. 在 LINE Developers Console 將 Webhook URL 設為 `/v1/hooks/line` 並執行 Verify。
7. 加官方帳號為好友，逐項驗收第 15.2 節。

### 15.2 驗收清單

2026-12-13 驗收結果（Phase 6～10 於 2026-12-14 補驗）：`[x]` 為已通過，括號註明驗證方式；`[ ]` 為尚未在實機驗證。

- [x] 1 對 1 文字來回正常，回答自動送回 LINE，尾標為 `[Reply]`（實機）
- [x] 1 對 1 圖片 2 MiB 內能轉給 Muse 並得到回答（實機）
- [x] 1 對 1 圖片超過 2 MiB 時改傳文字說明，不轉圖（實機）
- [x] 回答超過 45 秒未完成時，先收到「回答較長」通知與「取回回答」按鈕；完成後點按鈕取回完整回答，尾標 `[Reply]`，且不消耗 Push（實機）
- [x] 回答還在寫時點「取回回答」，回「還在寫」並附按鈕；沒有待取回時 1 對 1 回「目前沒有待取回的回答」，群組不回應（實機）
- [x] 人為延遲至 55 秒，回覆改走 Push，尾標為 `[Push N/180]` 且 `N` 正確遞增（實機；以 `LINE_REPLY_WINDOW_MS=1000` 模擬逾時。慢回答修訂後，只在「回答較長」通知送不出去時適用）
- [ ] 對群組 Push 時，`N` 依群組人數遞增，且下一次 Push 前與 LINE 回報的用量一致（僅整合測試；實機未驗證人數計法）
- [ ] 長文超過 5,000 字自動切成多則；超過 5 則時最後一則註明未送完（僅單元測試）
- [ ] Push 累計達 180 後停止 Push、Reply 照常、side chat 留有「本月 Push 已滿」紀錄；主動通知進入佇列並於下月補送（僅整合測試）
- [ ] Muse 回答逾 300 秒未完成時，依第 8.1 節處理且不重送（程式已處理，未實測）
- [x] 未許可群組 `@Muse` 不回覆（實機）
- [x] 已許可群組未 `@Muse` 不回覆；有 `@Muse` 才回，且轉交文字附發言者顯示名（實機）
- [x] 群組圖片一律忽略，不觸發任何回覆（實機）
- [x] `/chat` 列出 side chat，Quick Reply 切換後下一則訊息進新 side chat（實機）
- [x] 在未許可群組中 `/allow-group` 可執行，之後該群組才開始回覆；`/disallow-group` 後立即停止（實機）
- [x] 非擁有者傳訊與下指令一律無回應（實機（群組）；1 對 1 非擁有者僅整合測試）
- [x] `send_line_message` 主動通知能送達擁有者與已許可群組；`to` 為其他對象時被拒絕（實機（擁有者）；群組與拒絕為整合測試）
- [x] `send_line_message` 省略 `to` 時送給擁有者；`to` 填群組標籤時送到該群組（實機（省略）；群組標籤為整合測試）
- [x] `list_line_targets` 列出 `me` 與已許可群組的標籤，不含任何 LINE ID（整合測試）
- [x] `send_line_cards` 卡片正確顯示標題、說明、按鈕與圖片（實機）
- [x] `send_line_location` Location 卡片位置正確（實機）
- [x] 回答含 `line-ui` 區塊時轉成卡片，且 50 秒內走 Reply（實機）
- [x] 驗簽失敗的 webhook 回 401 且不進佇列；重複 `webhookEventId` 不重複投遞（401 實機（curl）；去重為上游測試）
- [x] read 角色呼叫 `send_line_*` 被拒絕（整合測試）
- [x] `/status` 回覆本月 Push 用量、目前 side chat、待取回回答數、排隊通知數與斷路器狀態；非擁有者無回應（實機（擁有者）；非擁有者為整合測試）
- [x] 圖文選單只出現在擁有者的 1 對 1 聊天，四格分別觸發取回回答、`/chat`、`/status`、`/help`（實機；只連結擁有者，其他好友未實機確認）
- [x] 1 對 1 分享位置後，Muse 收到含名稱、地址、座標的文字並據以回答；群組位置訊息忽略（實機（1 對 1）；群組忽略為單元測試）
- [x] 群組成員 60 秒內提及第 4 次起不回應，群組合計第 9 次起不回應；擁有者不受限制（實機（成員上限、擁有者豁免）；群組合計上限為整合測試）
- [x] 官方帳號被移出群組後，該群組自 `list_line_targets` 消失，對其主動通知被拒絕；再邀回需重新 `/allow-group`（實機（清單消失）；拒絕通知為整合測試）
- [x] 群組回答與「回答較長」通知都引用提問的那則訊息（實機（群組回答）；「回答較長」通知的引用為程式路徑，未在群組實測）
- [x] 1 對 1 即時回答不引用；經「取回回答」取回的回答引用原問題（實機）
- [x] LINE 拒絕引用（400）時拿掉引用重送一次，且不改走 Push（單元測試）
- [x] 群組中回覆官方帳號的訊息、不 `@`，Muse 會回答；回覆其他成員的訊息不觸發（實機）
- [x] 群組觸發時，Muse 收到 15 分鐘內最近的前文；`/disallow-group` 後前文立即清除（實機；15 分鐘與 15 則上限為單元測試）
- [x] 未許可群組的訊息不被暫存（整合測試）
- [x] 已許可群組傳 pptx、pdf、xlsx 後，side chat 收到上傳紀錄；`/files` 列出檔名、上傳者、時間，連結可下載原檔（實機（以 docx 驗證）；其他文件類型為單元測試）
- [x] 其他類型（例如 zip）只記錄為「未保存」；未許可群組的檔案不記錄（實機回報通過；未許可群組為整合測試）
- [x] `/delfile <編號>` 刪除後 `/files` 不再列出，舊連結回 404；連結 10 分鐘後失效（實機回報通過；10 分鐘失效為單元測試）
- [x] `list_line_files` 依群組標籤與關鍵字列出檔案並附下載連結（實機回報通過；關鍵字與群組篩選為整合測試）
- [x] 每筆檔案紀錄都顯示來源群組；群組被取消許可或移出後，`/files` 仍顯示原群組名稱（實機（顯示群組）；取消許可後保留名稱為單元測試）

## 16. 多 Muse 網頁聊天室與共用記憶（v3 草案）

本節是提案，尚未實作。標示【待確認】的項目確認後移除標記即成定版。第 1～15 節（LINE）的行為完全不變；LINE 仍只連到中樞的 Muse。

前提（2026-12-30 與擁有者確認）：3 個 Muse 帳號，都屬於擁有者本人、分工不同；操作介面是網頁聊天室而不是 LINE；記憶庫只存擁有者明確要求記住的事項。

### 16.1 架構

- 仍是同一個 Cloudflare Worker，不用 Rust 另寫。Muse Link、配對、憑證加密、投遞佇列、斷路器全部沿用。
- 每個 Muse 帳號一個 `Inbox` Durable Object。原本的 `personal` 是**中樞**，同時是第一個 Muse；新增的 Muse 用名稱 `muse:{id}`（`id` 為建立時的隨機值，改名不影響）。
- 每個 Muse 的 Durable Object 各自持有：配對與加密憑證（含該帳號的 SDK token）、投遞佇列、斷路器、side chat 清單。
- 中樞另外持有：Muse 登錄表、聊天室與訊息、記憶庫、網頁連線。
- 網頁與中樞之間用 WebSocket（Durable Object 的 hibernation API）。各 Muse 在等待回答時，把 `delta.text_append` 逐段轉給中樞，中樞廣播給所有已開啟的網頁，所以回答是邊寫邊顯示。
- 各 Muse 有自己的佇列，可同時工作，互不等待。
- 網頁沒有 LINE 的限制：沒有 `replyToken`、50 秒門檻、Push 額度與 5,000 字切段。等待 Muse 回答的 300 秒上限仍在。

```mermaid
flowchart LR
    B[瀏覽器 / 手機<br/>RWD 聊天室] <-->|WebSocket + HTTPS| W[Worker]
    W <--> H[中樞 Durable Object<br/>聊天室 / 登錄表 / 記憶庫]
    H -->|排入各自佇列| A[Muse 研究]
    H --> C[Muse 寫作]
    H --> D[Muse 程式]
    A & C & D -->|回答逐段送回| H
    A & C & D -.->|MCP：記憶庫、委派、發訊息到聊天室| H
    L[LINE] -->|v2 不變| H
```

### 16.2 登入與安全

登入方式定版（2026-12-30）：**Google 帳號登入**，由 Worker 自己實作，不經 Cloudflare Access。

- 流程是 OpenID Connect 授權碼流程加 PKCE：`GET /v1/app/login` 轉到 Google，`GET /v1/app/callback` 以授權碼向 Google 換取 ID token。`state` 與 `nonce` 各為隨機值，存在 10 分鐘有效的 `__Host-` cookie 中比對。
- 只接受一個帳號：ID token 的 `iss` 為 Google、`aud` 等於 `GOOGLE_CLIENT_ID`、未過期、`nonce` 相符、`email_verified` 為真，且 `email` 等於 `APP_OWNER_EMAIL`（不分大小寫）。其他 Google 帳號一律回 403，不建立工作階段，頁面不說明原因。
- 第一次成功登入時記下該帳號的 `sub`；之後 `sub` 也必須相同，避免電子郵件日後被轉給別的帳號。
- 工作階段：登入後發一個隨機 token 的 cookie（`__Host-museknock-app`，`Secure`、`HttpOnly`、`SameSite=Lax`），中樞只存其 SHA-256；30 天有效【待確認】，可在網頁登出，登出即刪除。最多同時 5 個工作階段（多台裝置）。
- 只要求 `openid email` 兩個範圍，不取得 Google 帳號的其他資料，也不保存 Google 的 access token。
- 設定：`GOOGLE_CLIENT_ID`（變數）、`GOOGLE_CLIENT_SECRET`（Secret）、`APP_OWNER_EMAIL`（變數）。三者有任一未設定時，`/app` 與 `/v1/app/*` 一律回 404。擁有者需在 Google Cloud Console 建立一個「網頁應用程式」類型的 OAuth 用戶端，重新導向 URI 填 `https://{Worker 網域}/v1/app/callback`。
- WebSocket 連線以同一個 cookie 驗證，並檢查 `Origin`。所有寫入請求檢查 `Origin`；回應帶嚴格的 CSP，不載入第三方腳本。
- Muse 的回答以純文字加有限的 Markdown 顯示，一律跳脫 HTML。
- `/mcp`、webhook、LINE 路由不受登入影響，維持原有的 token 與驗簽。

### 16.3 聊天室介面

- 單頁應用，放在 Workers Static Assets，路徑 `/app`。手機寬度（< 768px）時側欄收成抽屜，輸入列固定在底部；可加入主畫面（PWA manifest）。
- 版面：左側是聊天室清單、Muse 清單（名稱、分工、狀態燈）、記憶庫入口；右側是訊息串與輸入列。
- **聊天室**：可建立多個（例如依專案）。每個聊天室為每個 Muse 綁定一個該帳號的 side chat；未指定時用該 Muse 的預設 side chat。兩個聊天室綁到同一個 side chat 時，Muse 那一側的上下文是共用的。
- **指派**：輸入 `@` 跳出 Muse 選單；訊息開頭連續的 `@名稱` 是指派對象，可多個；`@all` 是全部。沒有 `@` 時交給該聊天室的預設 Muse。
- **回答**：每個被指派的 Muse 各有一則訊息泡泡，顯示名稱與代表色，狀態依序為「排隊中／處理中／完成／未完成／失敗」，內容即時串流。Muse 需要使用者核准動作時（事件 `approvals.snapshot`），泡泡顯示「需要到 Muse 中核准」。
- **附件**：可附一張圖片（JPEG / PNG / GIF / WebP，2 MiB 內），沿用第 6.3 節的 `items` 傳送；圖片本體不保存，訊息串只留「附了一張圖片」。
- **記住這則**：每則訊息都有「記住」按鈕，把內容（可先編輯）存入記憶庫。
- **紀錄**：訊息保存在中樞的 SQLite，永久保留直到擁有者刪除單則或清空聊天室【待確認：是否要自動過期】。這是對第 11 節「不存對話全文」的放寬，僅限網頁聊天室。
- 轉交給 Muse 的文字格式：`[MuseKnock 聊天室「{聊天室名稱}」]\n{內容}`（移除開頭的 `@名稱`）。

### 16.4 管理 Muse

在網頁的「Muse」頁操作：

- **新增**：填名稱、分工說明、代表色、目的地 side chat 的網址，以及**該帳號自己的 SDK token**；接著進入上游既有的登入流程（聯絡方式、密碼、一次性密碼、雙因素驗證）完成配對。
- 改名、改分工說明、設為聊天室預設、重新配對、移除（清除其配對、憑證與佇列；中樞的 Muse 不能移除）。
- 顯示每個 Muse 的配對狀態、斷路器狀態與佇列長度；可在此重設斷路器。
- 名稱規則：1～12 字，文字或數字，不含空白與 `@`，不分大小寫且不可重複，不可為 `all`。上限 5 個【待確認】。
- 每個 Muse 帳號各自在 Muse 中新增連接器，URL 為 `/mcp/{id}`（頁面上可複製），並使用**該 Muse 專屬的 MCP token**（2026-12-30 定版，見下）。

#### MCP token：每個 Muse 各自一個

- 新增 Muse 時由中樞產生一個隨機 token（32 位元組，前綴 `mkm_`），在網頁上**只顯示一次**供複製到該 Muse 帳號的連接器；中樞只保存其 SHA-256，之後無法再顯示。
- `/mcp/{id}` 只接受該 `id` 的 token，比對採固定時間；拿 A 的 token 打 B 的路徑、或打 `/mcp`，一律 401。
- 這個 token 的權限是「Muse 角色」：`memory_search`、`memory_save`、`memory_delete`、`list_muses`、`post_to_room`、`delegate_to_muse`，以及該 Muse 自己的唯讀狀態工具（`get_setup_status`、`list_side_chats`、`get_delivery_status`、`get_delivery_breaker`）。不含配對、設定連結與斷路器重設，這些改在網頁上操作；也不含 `send_line_*`。
- 中樞的 Muse 同樣有一個專屬 token 與 `/mcp/hub`。原本的 `/mcp` 與 `MCP_ADMIN_TOKEN`、`MCP_TOKEN`、`MCP_RECOVERY_TOKEN` 維持 v2 行為不變（含 LINE 工具）；這三個是 Worker Secrets，不與任何 Muse 專屬 token 相同。
- 網頁的 Muse 頁可**重新產生**（舊的立即失效）或**撤銷**某個 Muse 的 token。移除 Muse 時一併作廢。
- 工具呼叫的來源以 token 所屬的 Muse 為準，用於記憶的來源欄、委派的發出者與 `post_to_room` 的署名。

#### SDK token：每個帳號各自一個（2026-12-30 查證後定版）

依據 [Gadget SDK Token 條款](https://gadgets.muse.ai/sdk-terms)與 SDK 文件：

- 條款第 1、3 條：token 供「你自己的 Muse 帳號」個人、非商業使用；不得用 token 存取自己以外的 Muse 帳號。
- SDK 文件：Muse 只在配對當下記錄 gadget 的 SDK token；token 被撤銷後，用它配對的 gadget 就無法連線。

因此：

- Worker Secret `MUSE_SDK_TOKEN` 只屬於中樞的 Muse 帳號，不給其他 Muse 使用；`MUSE_NODE_ID`、`MUSE_REFRESH_TOKEN` 同樣只套用在中樞。
- 新增 Muse 時，擁有者先用該帳號登入 gadgets.muse.ai 簽發 token，再貼到新增表單。token 連同 node ID 與 refresh token 存進該 Muse 的 Durable Object，以 `CREDENTIAL_ENCRYPTION_KEY` 加密；之後的 token 更新使用這個保存值。網頁不會再顯示已保存的 token。
- 撤銷某個帳號的 token 只影響該 Muse；換 token 需對該 Muse 重新配對。

### 16.5 共用記憶庫

- 存在中樞的 SQLite（`app_memory`）。只存擁有者明確要求記住的事項；工作結果不會自動寫入。
- 每筆 500 字內、最多 300 筆【待確認】；滿了就拒絕新增。永久保存，直到刪除。
- 網頁的「記憶庫」頁：列出、搜尋、新增、編輯、刪除；每筆顯示來源與日期。
- 搜尋是關鍵字比對（以空白分隔的每個詞都要出現，不分大小寫），新到舊；不做語意搜尋。
- MCP 工具（皆 admin 限定；每個 Muse 都連到同一份）：

```ts
memory_search { query?: string, limit?: number }   // 1–30，預設 10；不帶 query 回傳最新的
memory_save   { text: string }                     // 只在使用者明確要求記住時呼叫
memory_delete { id: number }                       // 只在使用者明確要求忘記時呼叫
```

- 每筆記錄來源：`owner`（網頁）或呼叫工具的 Muse 名稱（由連接器路徑 `/mcp/{id}` 得知）。
- 讓 Muse 知道記憶庫存在：某個 side chat 第一次收到聊天室訊息時，在轉交文字前附一段說明，告訴 Muse「工作可能與使用者的偏好或既定事項有關時，先呼叫 `memory_search`；只有使用者明確說要記住才呼叫 `memory_save`」。Worker 不自動把記憶附在訊息前面【待確認】。

### 16.6 Muse 主動發言與委派

```ts
list_muses       {}                                // 唯讀：名稱、分工說明、是否可用；不含任何 ID
post_to_room     { room?: string, text: string }   // admin 限定；在聊天室留一則訊息，省略 room 為預設聊天室
delegate_to_muse { to: string, task: string }      // admin 限定；task 1–4000 字
```

- `post_to_room`：Muse 完成排程或長時間工作後主動回報用。訊息標示來源 Muse。
- `delegate_to_muse`：非同步，工具立即回傳「已交辦」。中樞把工作排入對象 Muse 的佇列，轉交格式 `[MuseKnock 委派，來自 {名稱}]\n{task}`；對象回答完成後，結果以 `[MuseKnock] {名稱} 回報：\n{回答}` 送回發出委派的那個 side chat。委派與回報在聊天室中顯示為一組可展開的紀錄。
- 防止循環：委派來的工作不能再委派；每個 Muse 每小時最多發出 10 次委派【待確認】；不能委派給自己。

### 16.7 路由

| 路由 | 用途 |
|---|---|
| `GET /app`、`/app/*` | 聊天室單頁應用（靜態檔） |
| `GET /v1/app/login`、`/callback`、`POST /v1/app/logout` | Google 登入與登出 |
| `GET /v1/app/ws` | WebSocket：訊息、串流片段、Muse 狀態 |
| `GET/POST/PATCH/DELETE /v1/app/rooms…`、`/messages…`、`/muses…`、`/memory…` | 聊天室、訊息、Muse 管理、記憶庫的 JSON API |
| `POST /mcp/{id}` | 該 Muse 的連接器，以該 Muse 專屬的 token 驗證；狀態工具作用在該 Muse，記憶、委派、聊天室工具轉到中樞 |
| `POST /mcp` | 不變，等同中樞 |

### 16.8 資料模型（中樞新增）

```sql
CREATE TABLE app_muses (
  id         TEXT PRIMARY KEY,                    -- 'hub' 或隨機值；Durable Object 名稱為 personal / muse:{id}
  name       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  note       TEXT,                                -- 分工說明
  color      TEXT NOT NULL,
  mcp_token_hash TEXT,                            -- 該 Muse 專屬 MCP token 的 SHA-256；NULL 表示已撤銷
  created_at INTEGER NOT NULL
);

CREATE TABLE app_sessions (                       -- 網頁工作階段
  token_hash TEXT PRIMARY KEY,                    -- cookie token 的 SHA-256
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE app_rooms (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  default_muse TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);

CREATE TABLE app_room_chats (                     -- 聊天室中每個 Muse 用哪個 side chat
  room_id      INTEGER NOT NULL,
  muse_id      TEXT NOT NULL,
  side_chat_id TEXT NOT NULL,
  PRIMARY KEY (room_id, muse_id)
);

CREATE TABLE app_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id    INTEGER NOT NULL,
  author     TEXT NOT NULL,                       -- 'owner' 或 muse id
  reply_to   INTEGER,                             -- Muse 的回答指向提問
  kind       TEXT NOT NULL,                       -- text / answer / post / delegation / report
  status     TEXT NOT NULL,                       -- done / queued / working / incomplete / failed / needs_approval
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE app_memory (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  text       TEXT NOT NULL,
  saved_by   TEXT NOT NULL,                       -- 'owner' 或 Muse 名稱
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
```

串流中的回答每 2 秒或結束時寫入一次 `app_messages`，避免每個片段都寫資料庫。

### 16.9 檔案異動

| 檔案 | 異動 |
|---|---|
| `src/webhook.ts` | `inbox(env)` 之外新增 `museInbox(env, id)` |
| `src/inbox.ts` | 接線：聊天室投遞走新的回覆路徑；非中樞的 Muse 把回答片段以 RPC 送回中樞；設定流程接受表單帶入的 SDK token |
| `src/line/reply.ts` | `converse` 增加可選的片段回呼 |
| `src/index.ts` | `/app`、`/v1/app/*`、`/mcp/{id}` |
| `src/mcp.ts` | 註冊記憶、委派與聊天室工具 |
| `wrangler.jsonc` | Static Assets 設定 |
| 新增 `src/app/auth.ts` | Google 登入（OIDC + PKCE）與工作階段 |
| 新增 `src/app/api.ts`、`ws.ts` | JSON API 與 WebSocket |
| 新增 `src/app/state.ts` | 第 16.8 節各表 |
| 新增 `src/app/muses.ts`、`dispatch.ts` | 登錄表、`@名稱` 解析與指派 |
| 新增 `src/app/memory.ts`、`delegate.ts` | 記憶庫、委派 |
| 新增 `web/` | 前端原始碼（TypeScript，以既有的 esbuild 打包；不引入前端框架【待確認】） |

### 16.10 實作順序

| Phase | 工作 | 完成條件 |
|---|---|---|
| 11.0 協定驗證 | 第二個帳號用自己的 SDK token 配對到第二個 Durable Object；兩個同時各開一條 Muse Link | 兩個帳號都能收發，互不影響。不成立則第 16.1 節須重新設計 |
| 11. 聊天室骨架 | 登入、靜態頁、WebSocket、`app_rooms`、`app_messages`；先只接中樞的 Muse，回答即時串流 | 在手機與電腦的網頁上與第一個 Muse 來回對話 |
| 12. 多 Muse | `app_muses`、`muse:{id}` Durable Object、新增與管理頁、`/mcp/{id}`、`@名稱` 指派 | `@研究 @寫作 …` 兩個 Muse 同時作答，各自一則泡泡 |
| 13. 共用記憶 | `app_memory`、記憶庫頁、「記住這則」、三個工具、首次說明 | 在 A 記住的事項，B 被問到時能查到並據以回答 |
| 14. 主動發言與委派 | `list_muses`、`post_to_room`、`delegate_to_muse`、防循環 | A 委派 B 後，A 的 side chat 收到 B 的回報，聊天室看得到這組紀錄 |

### 16.11 Phase 11 實作方式（2026-12-30）

- 已完成：Google 登入與工作階段、`app_sessions`／`app_rooms`／`app_messages`、JSON API、WebSocket、聊天室頁面（`web/`，以 esbuild 打包到 `web/dist`，不使用前端框架）、經中樞的 Muse 來回對話與即時串流。只有一個 Muse，畫面上稱為「主要」。
- 聊天室訊息以來源 `app` 進上游的投遞佇列，目的地是設定頁選定的 active side chat；聊天室各自綁定 side chat 留待 Phase 12。因此沿用上游的限制：每分鐘最多收 10 則、每分鐘最多投遞 3 則，且與 LINE、webhook 共用同一個佇列，逐則處理。被擋下的訊息會在回答泡泡中說明原因。
- 串流：`converse` 新增 `onAnswer` 回呼；中樞最多每 150 毫秒向網頁送一次目前的完整回答，每 2 秒寫一次資料庫。網頁斷線重連後會重新讀取該聊天室。
- 頁面在登入前不提供任何檔案：`/app` 由 Worker 先檢查工作階段，再轉給靜態資產。
- ID token 直接取自 Google 的 token 端點（TLS），依 OpenID Connect Core 3.1.3.7 不另驗簽章，但逐項檢查 `iss`、`aud`、`exp`、`nonce`、`email_verified`、`email`。
- 尚未實作，留待後續：圖片附件、「需要到 Muse 中核准」提示、「記住這則」（Phase 13）、`@名稱` 與多 Muse（Phase 12）。
- 部署前的設定：在 Google Cloud Console 建立「網頁應用程式」OAuth 用戶端，重新導向 URI 為 `https://{Worker 網域}/v1/app/callback`；設定 `GOOGLE_CLIENT_ID`、`APP_OWNER_EMAIL`（變數）與 `GOOGLE_CLIENT_SECRET`（Secret）。`wrangler deploy` 會先執行 `npm run build:web`。

### 16.12 驗收清單

- [ ] 以擁有者的 Google 帳號可登入；其他 Google 帳號回 403 且不建立工作階段；未登入時 `/v1/app/*` 回 401、`/app` 轉到登入（僅整合測試，Google 端為模擬；實機未驗證）
- [ ] `state` 或 `nonce` 不符、授權碼重放時登入失敗；登出後 cookie 失效；未設定登入變數時回 404（僅整合測試）
- [ ] 手機寬度下側欄收合、輸入列不被鍵盤遮住；電腦寬度下雙欄（本機瀏覽器以假資料檢視過 1280 與 390 寬；鍵盤遮擋需實機驗證）
- [ ] 送出訊息後，Muse 的回答逐段出現，完成後狀態為「完成」；重新整理後訊息仍在（僅整合測試，Muse 連線為模擬；實機未驗證）
- [ ] 回答逾 300 秒標為「未完成」並保留已收到的部分；需要核准時顯示提示（逾時已實作、未實測；核准提示尚未實作）
- [ ] 第二、第三個 Muse 以各自的 SDK token 完成配對；格式不符的 token 被拒絕；新增的 Muse 不讀取 `MUSE_SDK_TOKEN`
- [ ] `@名稱` 進入該 Muse 的 side chat；無 `@` 進預設 Muse；`@all` 全部都收到
- [ ] 兩個 Muse 同時處理各自的工作，互不等待
- [ ] 指派給未配對或斷路器已開的 Muse 時，立即顯示「無法接收工作」且不排入佇列
- [ ] 2 MiB 內的圖片能讓 Muse 看到並回答；超過時在送出前被擋下
- [ ] 記憶庫的新增、編輯、刪除、搜尋正常；超過筆數上限時拒絕
- [ ] 任一 Muse 的 `memory_save` 寫入後，網頁與另一個 Muse 的 `memory_search` 都查得到，來源欄正確
- [ ] 每個 Muse 的 MCP token 只能用在自己的 `/mcp/{id}`；用在其他 Muse 的路徑或 `/mcp` 回 401；重新產生後舊 token 立即失效
- [ ] Muse 專屬 token 無法呼叫配對、設定連結、斷路器重設與 `send_line_*`；`/mcp` 的 read 角色呼叫 `memory_*`、`post_to_room`、`delegate_to_muse` 被拒絕
- [ ] `delegate_to_muse` 的結果回到發出委派的 side chat；被委派的工作再委派時被拒絕
- [ ] 移除 Muse 後其名稱不可再指派，配對與憑證已清除
- [ ] 第 15.2 節（LINE）全部項目行為不變
