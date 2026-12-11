// Inbound routing for LINE (spec 7). Decides which webhook events reach Muse and
// wraps them in an envelope the Inbox delivers through the reply layer.
import type { LineBindings } from './api.ts'
import { parseCommand, type Command } from './commands.ts'

export type LineEvent = {
  webhookEventId: string
  replyToken?: string
  type: string
  source?: { type: string; userId?: string; groupId?: string; roomId?: string }
  message?: { id: string; type: string; text?: string }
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

export type Routed = { relayed: RoutedEvent[]; commands: Command[] }

function chatOf(source: LineEvent['source']): { chatId: string; chatType: Command['chatType'] } | null {
  if (source?.type === 'user' && source.userId) return { chatId: source.userId, chatType: 'user' }
  if (source?.type === 'group' && source.groupId) return { chatId: source.groupId, chatType: 'group' }
  if (source?.type === 'room' && source.roomId) return { chatId: source.roomId, chatType: 'room' }
  return null
}

export function routeEvents(env: LineBindings, events: LineEvent[], receivedAt: number): Routed {
  const owner = env.LINE_OWNER_USER_ID
  const routed: Routed = { relayed: [], commands: [] }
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
    // Phase 2/3: 1:1 chats with the owner only. Groups arrive in Phase 4.
    if (chat.chatType !== 'user' || chat.chatId !== owner) continue
    if (!text) continue
    const envelope: LineEnvelope = {
      v: 1,
      eventId: event.webhookEventId,
      lineId: owner,
      lineType: 'user',
      replyToken: event.replyToken,
      receivedAt,
      relay: '[LINE 1對1]\n' + text,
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
