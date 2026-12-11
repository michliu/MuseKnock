// Outbound layer (spec 8 and 10.4). Phase 1: message building, target checks and Push.
// Phase 2 adds Reply/Push selection, splitting, tags, the monthly counter and the queue.
import { z } from 'zod'
import { lineApi, type LineBindings, type LineMessage } from './api.ts'

export const lineId = /^[UCR][0-9a-f]{32}$/

export type LineTargetType = 'user' | 'group' | 'room'

export function targetType(id: string): LineTargetType | null {
  if (!lineId.test(id)) return null
  return id[0] === 'U' ? 'user' : id[0] === 'C' ? 'group' : 'room'
}

/** Only the owner and allowed groups may receive messages (spec 10). */
export function isAllowedTarget(env: LineBindings, to: string, allowedGroup: (id: string) => boolean) {
  const type = targetType(to)
  if (type === 'user') return !!env.LINE_OWNER_USER_ID && to === env.LINE_OWNER_USER_ID
  if (type === 'group' || type === 'room') return allowedGroup(to)
  return false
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

export function textMessage(text: string, quick?: QuickReplyInput): LineMessage {
  return quick?.length ? { type: 'text', text, quickReply: quickReply(quick) } : { type: 'text', text }
}

export type SendResult = { route: 'push' | 'reply'; messages: number }

export async function pushLine(env: LineBindings, to: string, messages: LineMessage[]): Promise<SendResult> {
  if (!messages.length || messages.length > 5) throw new Error('Send 1 to 5 LINE messages')
  await lineApi(env).push(to, messages)
  return { route: 'push', messages: messages.length }
}
