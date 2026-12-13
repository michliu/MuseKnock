// Inbound routing for LINE (spec 7). Decides which webhook events reach Muse and
// wraps them in an envelope the Inbox delivers through the reply layer.
import type { LineBindings } from './api.ts'
import { parseCommand, type Command } from './commands.ts'
import { retrieveKeyword } from './pending.ts'

export type LineEvent = {
  webhookEventId: string
  replyToken?: string
  type: string
  source?: { type: string; userId?: string; groupId?: string; roomId?: string }
  message?: {
    id: string
    type: string
    text?: string
    mention?: { mentionees: { index: number; length: number; type: string; isSelf?: boolean }[] }
  }
}

/** Stored as the queued event's text; Muse never sees it, only `relay`. */
export type LineEnvelope = {
  v: 1
  eventId: string
  lineId: string
  lineType: 'user' | 'group' | 'room'
  replyToken?: string
  receivedAt: number
  relay: string
  /** 1:1 image: fetched from LINE only at delivery time (spec 7.3). */
  image?: { messageId: string }
}

export const envelopePrefix = '{"v":1,'

export function parseEnvelope(text: string): LineEnvelope | null {
  if (!text.startsWith(envelopePrefix)) return null
  try {
    const value = JSON.parse(text) as LineEnvelope
    return value.v === 1 && typeof value.lineId === 'string' && typeof value.relay === 'string' ? value : null
  } catch {
    return null
  }
}

export type RoutedEvent = {
  key: string
  messageId?: string
  type: string
  text: string
  /** 1:1 chats that should show the loading animation. */
  loadingFor?: string
}

/** Two-way mode is on once the owner is configured; otherwise upstream behaviour applies. */
export function twoWay(env: LineBindings) {
  return !!env.LINE_OWNER_USER_ID
}

/** A group message that mentions the bot; the allowlist check happens in groups.ts. */
export type GroupCandidate = {
  eventId: string
  messageId: string
  groupId: string
  userId?: string
  replyToken?: string
  receivedAt: number
  text: string
}

/** A tap on 「取回回答」: answered by the Worker, never sent to Muse. */
export type Retrieval = {
  eventId: string
  chatId: string
  chatType: 'user' | 'group'
  replyToken: string
  receivedAt: number
}

export type Routed = {
  relayed: RoutedEvent[]
  commands: Command[]
  groupCandidates: GroupCandidate[]
  retrievals: Retrieval[]
}

/** Removes the bot's own @mentions (isSelf) from the text; null when the bot is not mentioned. */
export function stripSelfMentions(message: NonNullable<LineEvent['message']>): string | null {
  const text = message.text ?? ''
  const own = (message.mention?.mentionees ?? []).filter((m) => m.type === 'user' && m.isSelf === true)
  if (own.length === 0) return null
  let out = text
  for (const m of [...own].sort((a, b) => b.index - a.index)) {
    out = out.slice(0, m.index) + out.slice(m.index + m.length)
  }
  return out.replace(/[ \t]{2,}/g, ' ').trim()
}

function chatOf(source: LineEvent['source']): { chatId: string; chatType: Command['chatType'] } | null {
  if (source?.type === 'user' && source.userId) return { chatId: source.userId, chatType: 'user' }
  if (source?.type === 'group' && source.groupId) return { chatId: source.groupId, chatType: 'group' }
  if (source?.type === 'room' && source.roomId) return { chatId: source.roomId, chatType: 'room' }
  return null
}

export function routeEvents(env: LineBindings, events: LineEvent[], receivedAt: number): Routed {
  const owner = env.LINE_OWNER_USER_ID
  const routed: Routed = { relayed: [], commands: [], groupCandidates: [], retrievals: [] }
  if (!owner) return routed
  for (const event of events) {
    if (event.type !== 'message' || !event.message) continue
    const source = event.source
    const chat = chatOf(source)
    if (!chat) continue
    const text = event.message.type === 'text' ? event.message.text ?? '' : ''
    // Commands come first, ahead of the group gates, so /allow-group works in a new group.
    const command = parseCommand(text)
    if (command) {
      // Anyone but the owner is ignored silently (spec 9).
      if (source?.userId === owner) routed.commands.push({ ...command, ...chat, replyToken: event.replyToken })
      continue
    }
    // 「取回回答」 from the owner, or from anyone in a group (the allowlist is checked in the Inbox).
    if (text.trim() === retrieveKeyword && event.replyToken
      && (chat.chatType === 'group' || (chat.chatType === 'user' && chat.chatId === owner))) {
      routed.retrievals.push({
        eventId: event.webhookEventId, chatId: chat.chatId, chatType: chat.chatType,
        replyToken: event.replyToken, receivedAt,
      })
      continue
    }
    // Groups (spec 7): only text that @mentions the bot; images and rooms are ignored.
    if (chat.chatType === 'group') {
      if (event.message.type !== 'text') continue
      const stripped = stripSelfMentions(event.message)
      if (!stripped) continue
      routed.groupCandidates.push({
        eventId: event.webhookEventId,
        messageId: event.message.id,
        groupId: chat.chatId,
        userId: source?.userId,
        replyToken: event.replyToken,
        receivedAt,
        text: stripped,
      })
      continue
    }
    if (chat.chatType !== 'user' || chat.chatId !== owner) continue
    const image = event.message.type === 'image'
    if (!text && !image) continue
    const envelope: LineEnvelope = {
      v: 1,
      eventId: event.webhookEventId,
      lineId: owner,
      lineType: 'user',
      replyToken: event.replyToken,
      receivedAt,
      relay: image ? '' : '[LINE 1對1]\n' + text,
      ...(image ? { image: { messageId: event.message.id } } : {}),
    }
    routed.relayed.push({
      key: event.webhookEventId,
      messageId: event.message.id,
      type: 'message',
      text: JSON.stringify(envelope),
      loadingFor: owner,
    })
  }
  return routed
}
