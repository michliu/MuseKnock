// Group support (spec 7, Phase 4): allowlist gate, speaker display name, envelope.
import { lineApi, type LineBindings } from './api.ts'
import type { GroupCandidate, LineEnvelope, RoutedEvent } from './inbound.ts'

const fallbackName = '群組成員'

/** Per group and per member, owner exempt (spec 7.4). Excess messages are dropped silently. */
export const groupRateLimit = { windowMs: 60_000, perGroup: 8, perMember: 3 }

export type GroupAdmission = { eventId: string; groupId: string; userId?: string }

export function groupRelay(label: string, speaker: string, text: string) {
  return `[LINE 群組「${label}」] ${speaker}：${text}`
}

/** Keeps admitted candidates (allowed group, under the rate limit) and wraps them for delivery. No loading animation in groups. */
export async function relayGroups(
  env: LineBindings,
  candidates: GroupCandidate[],
  /** Allowlist and rate-limit check (the Inbox Durable Object): event id to group label, admitted events only. */
  admit: (items: GroupAdmission[]) => Promise<Record<string, string>>,
): Promise<RoutedEvent[]> {
  if (candidates.length === 0) return []
  const labels = await admit(candidates.map((c) => ({ eventId: c.eventId, groupId: c.groupId, userId: c.userId })))
  const allowed = candidates.filter((c) => labels[c.eventId])
  return Promise.all(allowed.map(async (c) => {
    const speaker = c.userId ? await displayName(env, c.groupId, c.userId) : fallbackName
    const envelope: LineEnvelope = {
      v: 1,
      eventId: c.eventId,
      lineId: c.groupId,
      lineType: 'group',
      replyToken: c.replyToken,
      receivedAt: c.receivedAt,
      relay: groupRelay(labels[c.eventId], speaker, c.text),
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
