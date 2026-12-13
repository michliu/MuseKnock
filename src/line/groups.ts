// Group support (spec 7, Phase 4): allowlist gate, speaker display name, envelope.
import { lineApi, type LineBindings } from './api.ts'
import type { GroupCandidate, LineEnvelope, RoutedEvent } from './inbound.ts'

const fallbackName = '群組成員'

export function groupRelay(label: string, speaker: string, text: string) {
  return `[LINE 群組「${label}」] ${speaker}：${text}`
}

/** Keeps candidates from allowed groups and wraps them for delivery. No loading animation in groups. */
export async function relayGroups(
  env: LineBindings,
  candidates: GroupCandidate[],
  /** Allowlist lookup (the Inbox Durable Object): labels of allowed groups only. */
  allowedLabels: (groupIds: string[]) => Promise<Record<string, string>>,
): Promise<RoutedEvent[]> {
  if (candidates.length === 0) return []
  const labels = await allowedLabels([...new Set(candidates.map((c) => c.groupId))])
  const allowed = candidates.filter((c) => labels[c.groupId])
  return Promise.all(allowed.map(async (c) => {
    const speaker = c.userId ? await displayName(env, c.groupId, c.userId) : fallbackName
    const envelope: LineEnvelope = {
      v: 1,
      eventId: c.eventId,
      lineId: c.groupId,
      lineType: 'group',
      replyToken: c.replyToken,
      receivedAt: c.receivedAt,
      relay: groupRelay(labels[c.groupId], speaker, c.text),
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
