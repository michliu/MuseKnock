// Inbound routing for LINE (spec 7). Decides which webhook events reach Muse and
// wraps them in an envelope the Inbox delivers through the reply layer.
import type { LineBindings } from './api.ts'
import { parseCommand, type Command } from './commands.ts'
import { retrieveKeyword } from './pending.ts'
import { decodeFileName } from './files.ts'
import type { ContextItem } from './state.ts'

export type LineEvent = {
  webhookEventId: string
  replyToken?: string
  type: string
  source?: { type: string; userId?: string; groupId?: string; roomId?: string }
  message?: {
    id: string
    type: string
    text?: string
    quoteToken?: string
    quotedMessageId?: string
    fileName?: string
    fileSize?: number
    title?: string
    address?: string
    latitude?: number
    longitude?: number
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
  /** The asker's message, quoted by group answers and delayed 1:1 answers (spec 8.6). */
  quoteToken?: string
  /** A record for the side chat only: posted without waiting for Muse's answer (spec 7.5). */
  note?: true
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
  quoteToken?: string
  /** True when the bot was @mentioned; otherwise the message must reply to a bot message. */
  mentioned: boolean
  quotedMessageId?: string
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
  /** Groups the bot left or was removed from (`leave` events). */
  leftGroups: string[]
  /** Group text for the context buffer; the Inbox keeps it only for allowed groups (spec 7.4). */
  groupContext: ContextItem[]
  /** Group file messages; the Inbox keeps them only for allowed groups (spec 7.5). */
  groupFiles: GroupFile[]
}

export type GroupFile = {
  groupId: string
  userId: string
  messageId: string
  fileName: string
  fileSize: number
  receivedAt: number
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

/** 1:1 location message (spec 7.2); null when LINE sent no coordinates. */
export function locationRelay(message: NonNullable<LineEvent['message']>): string | null {
  const { latitude, longitude } = message
  if (typeof latitude !== 'number' || typeof longitude !== 'number') return null
  if (!(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180)) return null
  const clean = (value?: string) => value?.replace(/\s+/g, ' ').trim().slice(0, 100) || null
  const title = clean(message.title)
  const address = clean(message.address)
  return [
    '[LINE 1對1] 使用者分享了位置',
    ...(title ? [`名稱：${title}`] : []),
    ...(address ? [`地址：${address}`] : []),
    `座標：${latitude}, ${longitude}`,
  ].join('\n')
}

/** LINE's tokens are short; anything odd is dropped rather than stored. */
function quoteOf(message: NonNullable<LineEvent['message']>) {
  const token = message.quoteToken
  return token && token.length <= 512 && /^[!-~]+$/.test(token) ? token : undefined
}

function chatOf(source: LineEvent['source']): { chatId: string; chatType: Command['chatType'] } | null {
  if (source?.type === 'user' && source.userId) return { chatId: source.userId, chatType: 'user' }
  if (source?.type === 'group' && source.groupId) return { chatId: source.groupId, chatType: 'group' }
  if (source?.type === 'room' && source.roomId) return { chatId: source.roomId, chatType: 'room' }
  return null
}

export function routeEvents(env: LineBindings, events: LineEvent[], receivedAt: number): Routed {
  const owner = env.LINE_OWNER_USER_ID
  const routed: Routed = { relayed: [], commands: [], groupCandidates: [], retrievals: [], leftGroups: [], groupContext: [], groupFiles: [] }
  if (!owner) return routed
  for (const event of events) {
    if (event.type === 'leave') {
      if (event.source?.type === 'group' && event.source.groupId) routed.leftGroups.push(event.source.groupId)
      continue
    }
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
    // Groups (spec 7.4): text that @mentions the bot or replies to a bot message; images and rooms are ignored.
    if (chat.chatType === 'group') {
      if (event.message.type === 'file') {
        const { fileName, fileSize } = event.message
        if (typeof fileName === 'string' && fileName.trim() && typeof fileSize === 'number' && fileSize >= 0) {
          routed.groupFiles.push({
            groupId: chat.chatId, userId: source?.userId ?? '', messageId: event.message.id,
            fileName: decodeFileName(fileName.trim()).slice(0, 255), fileSize, receivedAt,
          })
        }
        continue
      }
      if (event.message.type !== 'text') continue
      const stripped = stripSelfMentions(event.message)
      const body = (stripped ?? text).trim()
      if (!body) continue
      routed.groupContext.push({
        groupId: chat.chatId, userId: source?.userId ?? '', messageId: event.message.id, text: body, at: receivedAt,
      })
      const quotedMessageId = /^\d{1,30}$/.test(event.message.quotedMessageId ?? '') ? event.message.quotedMessageId : undefined
      if (stripped === null && !quotedMessageId) continue
      routed.groupCandidates.push({
        eventId: event.webhookEventId,
        messageId: event.message.id,
        groupId: chat.chatId,
        userId: source?.userId,
        replyToken: event.replyToken,
        receivedAt,
        text: body,
        quoteToken: quoteOf(event.message),
        mentioned: stripped !== null,
        ...(quotedMessageId ? { quotedMessageId } : {}),
      })
      continue
    }
    if (chat.chatType !== 'user' || chat.chatId !== owner) continue
    const image = event.message.type === 'image'
    const location = event.message.type === 'location' ? locationRelay(event.message) : null
    if (!text && !image && !location) continue
    const envelope: LineEnvelope = {
      v: 1,
      eventId: event.webhookEventId,
      lineId: owner,
      lineType: 'user',
      replyToken: event.replyToken,
      receivedAt,
      relay: image ? '' : location ?? '[LINE 1對1]\n' + text,
      ...(quoteOf(event.message) ? { quoteToken: quoteOf(event.message) } : {}),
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
