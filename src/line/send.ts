// Outbound layer (spec 8 and 10.4): splitting, tags, Reply/Push selection, the
// monthly Push counter and the next-month queue. Every LINE send goes through here.
import { z } from 'zod'
import { LineApiError, lineApi, type LineBindings, type LineMessage } from './api.ts'
import { pushMonthlyCap, taipeiMonth, type DeliveryOutcome, type LineState } from './state.ts'

export const lineId = /^[UCR][0-9a-f]{32}$/
export const replyWindowMs = 50_000

/** The Reply window; LINE_REPLY_WINDOW_MS may only shrink it (1,000 to 50,000 ms). */
export function replyWindow(env: LineBindings) {
  const value = Number(env.LINE_REPLY_WINDOW_MS)
  return Number.isInteger(value) && value >= 1_000 && value <= replyWindowMs ? value : replyWindowMs
}
export const textLimit = 5_000
export const maxMessages = 5
const tagReserve = 20 // "\n\n[Push 180/180]" is 16 code units.
const truncatedNotice = '\n\n（內容過長，未送完）'

export type LineTargetType = 'user' | 'group' | 'room'

export function targetType(id: string): LineTargetType | null {
  if (!lineId.test(id)) return null
  return id[0] === 'U' ? 'user' : id[0] === 'C' ? 'group' : 'room'
}

/** Resolves a tool's `to` (spec 10): omitted or "me", a group label, or an allowed ID. */
export function resolveTarget(env: LineBindings, state: LineState, to: string | undefined): string | null {
  const owner = env.LINE_OWNER_USER_ID
  const value = to?.trim()
  if (!value || value.toLowerCase() === 'me') return owner ?? null
  const type = targetType(value)
  if (type === 'user') return value === owner ? value : null
  if (type) return state.allowedGroupIds().has(value) ? value : null
  return state.groupByLabel(value)
}

export const quickReplyInput = z
  .array(z.object({ label: z.string().min(1).max(20), text: z.string().min(1).max(300) }))
  .min(1)
  .max(13)

export type QuickReplyInput = z.infer<typeof quickReplyInput>

export function quickReply(items: QuickReplyInput) {
  return {
    items: items.map(({ label, text }) => ({ type: 'action', action: { type: 'message', label, text } })),
  }
}

/** Never cut between the halves of a surrogate pair. */
function safeCut(text: string, at: number) {
  const code = text.charCodeAt(at - 1)
  return code >= 0xd800 && code <= 0xdbff ? at - 1 : at
}

/** Moves a cut that would split a URL to the URL's start. */
function avoidUrl(text: string, at: number) {
  let start = at
  while (start > 0 && !/\s/.test(text[start - 1])) start--
  let end = at
  while (end < text.length && !/\s/.test(text[end])) end++
  const word = text.slice(start, end)
  return start < at && end > at && /https?:\/\//.test(word) && start > 0 ? start : at
}

function cutPoint(text: string, limit: number) {
  const window = text.slice(0, limit + 1)
  for (const boundary of ['\n\n', '\n']) {
    const at = window.lastIndexOf(boundary, limit - boundary.length)
    if (at >= limit / 2) return at + boundary.length
  }
  const space = window.lastIndexOf(' ', limit - 1)
  if (space >= limit / 2) return space + 1
  return safeCut(text, avoidUrl(text, limit))
}

/**
 * Splits text into at most `maxMessages` chunks of `textLimit` UTF-16 units (spec 8.3),
 * leaving room for a tag in the last chunk and marking truncation.
 */
export function splitText(text: string, slots = maxMessages): string[] {
  const chunks: string[] = []
  let rest = text.trim()
  while (rest && chunks.length < slots) {
    const last = chunks.length === slots - 1
    const limit = textLimit - tagReserve - (last ? truncatedNotice.length : 0)
    if (rest.length <= textLimit - tagReserve) {
      chunks.push(rest)
      rest = ''
      break
    }
    const at = last ? safeCut(rest, limit) : cutPoint(rest, limit)
    chunks.push(rest.slice(0, at).trimEnd())
    rest = rest.slice(at).trimStart()
  }
  if (rest) chunks[chunks.length - 1] += truncatedNotice
  return chunks
}

export function textMessages(text: string, quick?: QuickReplyInput): LineMessage[] {
  const messages: LineMessage[] = splitText(text).map((chunk) => ({ type: 'text', text: chunk }))
  if (quick?.length && messages.length) messages[messages.length - 1].quickReply = quickReply(quick)
  return messages
}

/** Appends the delivery tag (spec 8.3) to the last text message. */
export function applyTag(messages: LineMessage[], tag: string): LineMessage[] {
  const tagged = messages.map((message) => ({ ...message }))
  const last = tagged[tagged.length - 1]
  if (last?.type === 'text') {
    last.text = `${last.text}\n\n${tag}`
    return tagged
  }
  if (tagged.length < maxMessages) {
    // LINE shows a Quick Reply only on the last message, so it moves to the tag message.
    const { quickReply, ...rest } = last
    tagged[tagged.length - 1] = rest as LineMessage
    return [...tagged, { type: 'text', text: tag, ...(quickReply ? { quickReply } : {}) }]
  }
  for (let i = tagged.length - 1; i >= 0; i--) {
    if (tagged[i].type === 'text') {
      tagged[i].text = `${tagged[i].text}\n\n${tag}`
      return tagged
    }
  }
  return tagged
}

export type Outbound = {
  env: LineBindings
  state: LineState
  now?: () => number
}

export type SendResult =
  | { route: 'reply'; messages: number }
  | { route: 'push'; messages: number; pushUsed: number }
  | { route: 'cap_reached'; pushUsed: number }

async function pushCost(env: LineBindings, to: string) {
  if (targetType(to) !== 'group') return 1
  try {
    return Math.max(1, await lineApi(env).groupMemberCount(to))
  } catch {
    return 1
  }
}

/** Bot messages in a group, so replying to them triggers Muse (spec 7.4). */
function rememberSent(out: Outbound, to: string, ids: string[]) {
  if (targetType(to) === 'group' && ids.length) out.state.recordBotMessages(to, ids, (out.now ?? Date.now)())
}

/** Sends `messages` (untagged) to `to`, by Reply when `reply` allows it, else by Push. */
export async function sendLine(
  out: Outbound,
  to: string,
  messages: LineMessage[],
  reply?: { eventId: string; receivedAt: number },
): Promise<SendResult> {
  if (!messages.length || messages.length > maxMessages) throw new Error('Send 1 to 5 LINE messages')
  const now = out.now ?? Date.now
  const api = lineApi(out.env)
  if (reply && now() - reply.receivedAt <= replyWindow(out.env)) {
    const token = out.state.takeReplyToken(reply.eventId)
    if (token) {
      try {
        rememberSent(out, to, await api.reply(token, applyTag(messages, '[Reply]')))
        return { route: 'reply', messages: messages.length }
      } catch (error) {
        // An expired or used token falls back to Push; anything else is a real failure.
        if (!(error instanceof LineApiError && error.status === 400)) throw error
      }
    }
  }
  const t = now()
  const month = taipeiMonth(t)
  let used = out.state.pushUsed(month)
  try {
    used = Math.max(used, await api.quotaConsumption())
  } catch (error) {
    console.warn('LINE quota lookup failed; using the local Push counter', String(error))
  }
  const cost = await pushCost(out.env, to)
  if (used + cost > pushMonthlyCap) return { route: 'cap_reached', pushUsed: used }
  const n = used + cost
  rememberSent(out, to, await api.push(to, applyTag(messages, `[Push ${n}/${pushMonthlyCap}]`)))
  out.state.setPushUsed(month, n, t)
  return { route: 'push', messages: messages.length, pushUsed: n }
}

export function outcomeOf(result: SendResult): DeliveryOutcome {
  return result.route
}

/** Sends queued proactive pushes from earlier months (spec 8.2). */
export async function drainPushQueue(out: Outbound) {
  const now = out.now ?? Date.now
  const month = taipeiMonth(now())
  for (const entry of out.state.queuedPushes()) {
    if (taipeiMonth(entry.queuedAt) === month) continue
    const result = await sendLine(out, entry.lineId, entry.messages)
    if (result.route === 'cap_reached') return
    out.state.dropQueuedPush(entry.id)
  }
}
