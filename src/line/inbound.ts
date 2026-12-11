// Inbound routing for LINE (spec 7). Decides which webhook events reach Muse and
// wraps them in an envelope the Inbox delivers through the reply layer.
import type { LineBindings } from './api.ts'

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

export function routeEvents(env: LineBindings, events: LineEvent[], receivedAt: number): RoutedEvent[] {
  const owner = env.LINE_OWNER_USER_ID
  const routed: RoutedEvent[] = []
  if (!owner) return routed
  for (const event of events) {
    if (event.type !== 'message' || !event.message) continue
    const source = event.source
    // Phase 2: 1:1 chats with the owner only. Groups arrive in Phase 4.
    if (source?.type !== 'user' || source.userId !== owner) continue
    if (event.message.type !== 'text' || !event.message.text) continue
    const envelope: LineEnvelope = {
      v: 1,
      eventId: event.webhookEventId,
      lineId: owner,
      lineType: 'user',
      replyToken: event.replyToken,
      receivedAt,
      relay: '[LINE 1對1]\n' + event.message.text,
    }
    routed.push({
      key: event.webhookEventId,
      messageId: event.message.id,
      type: 'message',
      text: JSON.stringify(envelope),
      loadingFor: owner,
    })
  }
  return routed
}
