// Assembles Muse's answer to one posted message from the side chat event stream.
// Ported from muse-gadget-sdk linux/src/musegadget/muse_turn.py, narrowed to what
// Phase 0.5 observed (spec 6.4).

const replyQuietMs = 3_000 // REPLY_QUIET_S
const busyQuietMs = 30_000 // DETAIL_REPLY_QUIET_S
const emptyReplyGraceMs = 1_000 // EMPTY_REPLY_GRACE_S
const startFallbackMs = 10_000
const maxPending = 64
const maxReplies = 32
const maxTextBytes = 64 * 1024
const terminalStatuses = new Set(['completed', 'failed', 'errored', 'cancelled', 'canceled'])
const messageEvents = new Set(['delta.message_start', 'delta.text_append', 'delta.message_done', 'message.assistant'])
// C0 and C1 controls except tab and newline, and lone surrogates.
const controls = /[\x00-\x08\x0b-\x1f\x7f-\x9f]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

type Reply = { text: string; done: boolean }
type Raw = { t: number; event: Record<string, unknown> }

const strip = (text: string) => text.replace(controls, '')
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

export class TurnTracker {
  private userMessageId?: string
  private acknowledgedAt?: number
  private started = false
  private pending: Raw[] = []
  private readonly replies = new Map<string, Reply>()
  private terminal = false
  private busy = false
  private lastActivity = 0

  /** Feed one NDJSON line from /chat/subscribe. */
  push(line: string, t: number) {
    let event: Record<string, unknown>
    try {
      event = record(JSON.parse(line))
    } catch {
      return
    }
    if (event.type !== 'event' || typeof event.event !== 'string') return
    if (this.userMessageId === undefined) {
      // Events before the acknowledgement include the subscription's snapshot of old state.
      if (this.pending.length < maxPending) this.pending.push({ t, event })
      return
    }
    this.apply(event, t)
  }

  /** The posted message's id, from the /chat/stream acknowledgement. */
  acknowledge(messageId: string, t = Date.now()) {
    this.userMessageId = messageId
    this.acknowledgedAt = t
    this.lastActivity = t
    const pending = this.pending
    this.pending = []
    for (const { event, t: at } of pending) this.apply(event, at)
  }

  private apply(event: Record<string, unknown>, t: number) {
    const name = event.event as string
    const payload = record(event.payload)
    if (name === 'message.user') {
      if (payload.message_id === this.userMessageId) {
        this.started = true
        this.lastActivity = t
      }
      return
    }
    if (!this.started) return
    if (name === 'task.status') {
      const status = payload.status
      if (typeof status === 'string') {
        this.terminal = terminalStatuses.has(status)
        this.busy = !this.terminal
        this.lastActivity = t
      }
      return
    }
    if (name === 'agent.status') {
      this.lastActivity = t
      return
    }
    if (!messageEvents.has(name)) return
    const id = payload.message_id
    if (typeof id !== 'string' || !id || id === this.userMessageId || payload.role === 'user') return
    let reply = this.replies.get(id)
    if (!reply) {
      if (this.replies.size >= maxReplies) return
      reply = { text: '', done: false }
      this.replies.set(id, reply)
    }
    this.lastActivity = t
    if (name === 'delta.text_append' && typeof payload.text === 'string' && !reply.done) {
      reply.text += strip(payload.text)
    }
    if (name === 'delta.message_done' || name === 'message.assistant') {
      let completed: unknown = payload.display_text
      if (typeof completed !== 'string') {
        completed = typeof payload.transcript === 'string' ? payload.transcript : payload.content
      }
      if (typeof completed === 'string' && completed) reply.text = strip(completed)
      if (name === 'delta.message_done' || payload.display_text_ready !== false) reply.done = true
    }
    if (new TextEncoder().encode(reply.text).length > maxTextBytes) {
      throw new Error('Muse returned more than 64 KiB of reply text')
    }
  }

  /** Whether Muse is done answering at time `t`. */
  complete(t: number) {
    if (this.userMessageId === undefined) return false
    if (!this.started && this.acknowledgedAt !== undefined && t - this.acknowledgedAt > startFallbackMs) {
      // Muse did not echo the message; count from the acknowledgement instead.
      this.started = true
    }
    if (!this.started) return false
    const quiet = t - this.lastActivity
    const replies = [...this.replies.values()]
    if (!replies.length) return this.terminal && quiet >= emptyReplyGraceMs
    if (!replies.every((reply) => reply.done)) return false
    if (this.terminal) return quiet >= replyQuietMs
    return quiet >= (this.busy ? busyQuietMs : replyQuietMs)
  }

  answer() {
    return [...this.replies.values()]
      .map((reply) => reply.text.trim())
      .filter(Boolean)
      .join('\n\n')
  }
}
