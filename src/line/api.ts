// Thin wrapper over the LINE Messaging API endpoints this fork uses (spec 6.2).

export type LineBindings = {
  LINE_CHANNEL_ACCESS_TOKEN?: string
  LINE_OWNER_USER_ID?: string
  /** Test-only: shrink the 50 s Reply window to force Push in acceptance checks. */
  LINE_REPLY_WINDOW_MS?: string
}

export type LineMessage = { type: string } & Record<string, unknown>

const api = 'https://api.line.me'
const dataApi = 'https://api-data.line.me'

export class LineApiError extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`LINE ${status}: ${body.slice(0, 300)}`)
  }
}

export class LineNotConfigured extends Error {
  constructor() {
    super('Configure LINE_CHANNEL_ACCESS_TOKEN first')
  }
}

export function lineApi(env: LineBindings) {
  const token = env.LINE_CHANNEL_ACCESS_TOKEN
  if (!token) throw new LineNotConfigured()
  const auth = { Authorization: `Bearer ${token}` }

  async function call(path: string, init: RequestInit = {}, base = api) {
    const response = await fetch(base + path, {
      ...init,
      headers: { ...auth, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
      signal: AbortSignal.timeout(15_000),
    })
    if (!response.ok) throw new LineApiError(response.status, await response.text().catch(() => ''))
    return response
  }

  return {
    async reply(replyToken: string, messages: LineMessage[]) {
      await call('/v2/bot/message/reply', {
        method: 'POST',
        body: JSON.stringify({ replyToken, messages }),
      })
    },
    /** `retryKey` makes a retried push idempotent on LINE's side. */
    async push(to: string, messages: LineMessage[], retryKey: string = crypto.randomUUID()) {
      await call('/v2/bot/message/push', {
        method: 'POST',
        headers: { 'X-Line-Retry-Key': retryKey },
        body: JSON.stringify({ to, messages }),
      })
    },
    async loading(chatId: string, loadingSeconds: number) {
      await call('/v2/bot/chat/loading/start', {
        method: 'POST',
        body: JSON.stringify({ chatId, loadingSeconds }),
      })
    },
    content(messageId: string) {
      return call(`/v2/bot/message/${encodeURIComponent(messageId)}/content`, {}, dataApi)
    },
    async groupMemberProfile(groupId: string, userId: string) {
      const response = await call(
        `/v2/bot/group/${encodeURIComponent(groupId)}/member/${encodeURIComponent(userId)}`,
      )
      return (await response.json()) as { displayName?: string }
    },
    async groupSummary(groupId: string) {
      const response = await call(`/v2/bot/group/${encodeURIComponent(groupId)}/summary`)
      return (await response.json()) as { groupName?: string }
    },
    async groupMemberCount(groupId: string) {
      const response = await call(`/v2/bot/group/${encodeURIComponent(groupId)}/members/count`)
      return ((await response.json()) as { count: number }).count
    },
    /** Messages LINE has counted against this month's quota. */
    async quotaConsumption() {
      const response = await call('/v2/bot/message/quota/consumption')
      const usage = ((await response.json()) as { totalUsage?: unknown }).totalUsage
      if (typeof usage !== 'number' || !Number.isInteger(usage) || usage < 0) throw new Error('Invalid LINE quota response')
      return usage
    },
  }
}
