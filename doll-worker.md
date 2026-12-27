# Doll Worker（FloatLayer 人偶詢問 Muse）

FloatLayer 人偶的文字問題經這個獨立 Worker 送進專屬 Muse side chat，
Muse 處理（有記憶、能用工具）後，回答存 Durable Object，App 輪詢取回顯示在泡泡。
與 `museknock-line`（LINE）是**兩個獨立 Worker**：各自配對、各自 Durable Object、
各自 secrets，互不影響。程式碼共用同一份，差別只在 wrangler 設定
（`wrangler.doll.jsonc`，name `museknock-doll`，無 R2）。

## API

```
POST /v1/doll/ask
Authorization: Bearer <DOLL_TOKEN>
Content-Type: application/json
{"question": "今天有什麼重要信？"}

→ 202 {"id": "<uuid>"}
→ 400 {"status":"error","error":"invalid_question"}   問題空白或超過 4000 字
→ 401                                                  token 錯誤
→ 429 {"status":"error","error":"rate_limited"}        來源限流（10 次/分鐘）
→ 503 {"status":"error","error":"doll_not_configured"|"not_paired"|"no_destination"|"unavailable"}

GET /v1/doll/answer?id=<uuid>
Authorization: Bearer <DOLL_TOKEN>

→ 200 {"status":"pending"}
→ 200 {"status":"done","answer":"..."}
→ 200 {"status":"error","error":"timeout"|"no_answer"|...}   300 秒未完成標 timeout
→ 404 {"status":"error","error":"not_found"}
```

App 建議每 2 秒輪詢、總逾時 180 秒後 fallback。回答紀錄保留 24 小時。

注意既有 delivery queue 的節奏：來源 ingress 10 次/分鐘、投遞 3 次/分鐘，
連續快問會排隊，屬原型可接受範圍。

## Secrets（全部用 `wrangler secret put --config wrangler.doll.jsonc <NAME>` 設定）

| 名稱 | 用途 | 產生方式 |
|---|---|---|
| `MCP_ADMIN_TOKEN` | MCP admin（配對、設定連結） | `openssl rand -hex 32`，與 LINE Worker 的不同 |
| `CREDENTIAL_ENCRYPTION_KEY` | 配對憑證加密 | `openssl rand -hex 32`，備份到密碼管理器，每次部署沿用 |
| `MUSE_SDK_TOKEN` | Muse Gadget SDK token | gadgets.muse.ai 取得（個人、非商業） |
| `DOLL_TOKEN` | FloatLayer App 呼叫 ask/answer | `openssl rand -hex 32` 自訂產生；同一值貼進 FloatLayer 設定「Muse token」欄位 |

token 值不要進 repo、對話或記憶；App 端以 Keystore 加密儲存。

## 部署（需要有 Workers 權限的 Cloudflare 登入）

```bash
cd <MuseKnock repo>
git checkout doll-provider
npm ci
npx wrangler login            # 互動式，需帳號本人操作
npm run deploy:doll           # wrangler deploy --config wrangler.doll.jsonc --minify
for s in MCP_ADMIN_TOKEN CREDENTIAL_ENCRYPTION_KEY MUSE_SDK_TOKEN DOLL_TOKEN; do
  npx wrangler secret put --config wrangler.doll.jsonc "$s"
done
```

部署後 Worker URL 形如 `https://museknock-doll.<account>.workers.dev`。

## 配對專屬 side chat（部署後一次）

1. 在 Muse 建一個專屬 side chat（名稱以 ⌛️ 開頭），取得其 session ID。
2. 用 `MCP_ADMIN_TOKEN` 連 Worker 的 `/mcp`（custom connector 或 MCP client），
   呼叫 `create_browser_setup_link`，`sessionId` 帶專屬 side chat 的 ID。
3. 帳號本人開啟回傳的瀏覽器設定連結（10 分鐘、一次性）完成授權；
   成功後該 chat 自動註冊為目的地並收到 setup complete 通知。
4. `get_setup_status` 應回 `ready: true`。

## 端到端驗證

```bash
BASE=https://museknock-doll.<account>.workers.dev
ID=$(curl -s -X POST "$BASE/v1/doll/ask" \
  -H "Authorization: Bearer $DOLL_TOKEN" -H 'Content-Type: application/json' \
  -d '{"question":"用一句話自我介紹"}' | python3 -c 'import sys,json;print(json.load(sys.stdin)["id"])')
curl -s "$BASE/v1/doll/answer?id=$ID" -H "Authorization: Bearer $DOLL_TOKEN"
# 每 2 秒重複到 status=done
```

FloatLayer 設定：模式選「詢問 Muse」，Worker URL 填 `$BASE`，token 填 `DOLL_TOKEN` 的值。
