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

const quotable = new Set(['text', 'textV2', 'sticker'])

/** Puts `quoteToken` on the first message LINE lets quote (text, textV2, sticker). */
export function withQuote(messages: LineMessage[], quoteToken?: string): LineMessage[] {
  if (!quoteToken) return messages
  const i = messages.findIndex((m) => quotable.has(m.type))
  if (i < 0) return messages
  return messages.map((m, j) => (j === i ? { ...m, quoteToken } : m))
}

function withoutQuotes(messages: LineMessage[]) {
  return messages.map(({ quoteToken: _quoteToken, ...m }) => m as LineMessage)
}

const hasQuote = (messages: LineMessage[]) => messages.some((m) => 'quoteToken' in m)

/**
 * IDs of sent messages from a Reply / Push response. They exceed 2^53, so they are read
 * from the raw text as strings: JSON.parse would round them.
 */
export function sentMessageIds(body: string): string[] {
  const start = body.indexOf('"sentMessages"')
  if (start < 0) return []
  return [...body.slice(start).matchAll(/"id"\s*:\s*"?(\d{1,30})"?/g)].map((m) => m[1])
}

export function lineApi(env: LineBindings) {
  const token = env.LINE_CHANNEL_ACCESS_TOKEN
  if (!token) throw new LineNotConfigured()
  const auth = { Authorization: `Bearer ${token}` }

  async function call(path: string, init: RequestInit = {}, base = api, timeoutMs = 15_000) {
    const response = await fetch(base + path, {
      ...init,
      headers: { ...auth, ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!response.ok) throw new LineApiError(response.status, await response.text().catch(() => ''))
    return response
  }

  /** A quote LINE refuses (400) must not cost the answer: retry once without it. */
  async function quoted(messages: LineMessage[], send: (messages: LineMessage[]) => Promise<Response>): Promise<string[]> {
    let response: Response
    try {
      response = await send(messages)
    } catch (error) {
      if (!(error instanceof LineApiError && error.status === 400 && hasQuote(messages))) throw error
      console.warn('LINE refused the quote; sending without it')
      response = await send(withoutQuotes(messages))
    }
    return sentMessageIds(await response.text().catch(() => ''))
  }

  return {
    /** Returns the sent message IDs (strings). */
    async reply(replyToken: string, messages: LineMessage[]) {
      return quoted(messages, (m) => call('/v2/bot/message/reply', {
        method: 'POST',
        body: JSON.stringify({ replyToken, messages: m }),
      }))
    },
    /** `retryKey` makes a retried push idempotent on LINE's side. */
    /** Returns the sent message IDs (strings). */
    async push(to: string, messages: LineMessage[], retryKey: string = crypto.randomUUID()) {
      // A retry without the quote is a different request, so it gets its own retry key.
      let key = retryKey
      return quoted(messages, (m) => {
        const k = key
        key = crypto.randomUUID()
        return call('/v2/bot/message/push', {
          method: 'POST',
          headers: { 'X-Line-Retry-Key': k },
          body: JSON.stringify({ to, messages: m }),
        })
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
    /** Large files (spec 7.5): the timeout covers streaming the whole body. */
    fileContent(messageId: string) {
      return call(`/v2/bot/message/${encodeURIComponent(messageId)}/content`, {}, dataApi, 5 * 60_000)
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
