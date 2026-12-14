// Group support (spec 7, Phase 4): allowlist gate, speaker display name, envelope.
import { lineApi, type LineBindings } from './api.ts'
import type { GroupCandidate, LineEnvelope, RoutedEvent } from './inbound.ts'
import type { ContextItem } from './state.ts'

const fallbackName = '群組成員'

/** Per group and per member, owner exempt (spec 7.4). Excess messages are dropped silently. */
export const groupRateLimit = { windowMs: 60_000, perGroup: 8, perMember: 3 }

export type GroupAdmission = {
  eventId: string
  messageId: string
  groupId: string
  userId?: string
  mentioned: boolean
  quotedMessageId?: string
}

/** An admitted group message: its group's label and the earlier context (spec 7.4). */
export type Admitted = { label: string; context: { userId: string; text: string }[] }

export function groupRelay(label: string, speaker: string, text: string, context: { speaker: string; text: string }[] = []) {
  const question = `[LINE 群組「${label}」] ${speaker}：${text}`
  if (!context.length) return question
  return [
    `[LINE 群組「${label}」最近的對話，供參考]`,
    ...context.map((c) => `${c.speaker}：${c.text}`),
    '---',
    question,
  ].join('\n')
}

/** Keeps admitted candidates (allowed group, under the rate limit) and wraps them for delivery. No loading animation in groups. */
export async function relayGroups(
  env: LineBindings,
  candidates: GroupCandidate[],
  context: ContextItem[],
  /** The Inbox Durable Object: stores context for allowed groups, then admits candidates (allowlist, trigger, rate limit). */
  admit: (items: GroupAdmission[], context: ContextItem[]) => Promise<Record<string, Admitted>>,
): Promise<RoutedEvent[]> {
  if (candidates.length === 0 && context.length === 0) return []
  const admitted = await admit(candidates.map((c) => ({
    eventId: c.eventId, messageId: c.messageId, groupId: c.groupId, userId: c.userId, mentioned: c.mentioned,
    ...(c.quotedMessageId ? { quotedMessageId: c.quotedMessageId } : {}),
  })), context)
  const allowed = candidates.filter((c) => admitted[c.eventId])
  // One profile lookup per member per webhook, shared by speakers and context lines.
  const names = new Map<string, Promise<string>>()
  const nameOf = (groupId: string, userId: string) => {
    if (!userId) return Promise.resolve(fallbackName)
    const key = groupId + userId
    if (!names.has(key)) names.set(key, displayName(env, groupId, userId))
    return names.get(key)!
  }
  return Promise.all(allowed.map(async (c) => {
    const { label, context: earlier } = admitted[c.eventId]
    const speaker = await nameOf(c.groupId, c.userId ?? '')
    const lines = await Promise.all(earlier.map(async (e) => ({ speaker: await nameOf(c.groupId, e.userId), text: e.text })))
    const envelope: LineEnvelope = {
      v: 1,
      eventId: c.eventId,
      lineId: c.groupId,
      lineType: 'group',
      replyToken: c.replyToken,
      receivedAt: c.receivedAt,
      relay: groupRelay(label, speaker, c.text, lines),
      ...(c.quoteToken ? { quoteToken: c.quoteToken } : {}),
    }
    return { key: c.eventId, messageId: c.messageId, type: 'message', text: JSON.stringify(envelope) }
  }))
}

async function displayName(env: LineBindings, groupId: string, userId: string) {
  try {
    const name = (await lineApi(env).groupMemberProfile(groupId, userId)).displayName?.trim()
    return name ? name.slice(0, 50) : fallbackName
  } catch {
    // Profile lookups fail for members who have not consented; the message still goes through.
    return fallbackName
  }
}
