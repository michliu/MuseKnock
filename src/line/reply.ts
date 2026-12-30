// Reply layer (spec 8.1 and 6.4): subscribe to the side chat, post one message,
// then assemble Muse's answer from the chat event stream.
import type { Outcome } from '../delivery.ts'
import { sideChatId } from '../muse-device.ts'
import { openChannel, withLink, type Vm } from '../link/chat.ts'
import { bodyEnvelope, ControlMessages, controlMessage, requestEnvelope } from '../link/wire.ts'
import { TurnTracker } from './turn.ts'

const controlStream = 1
const subscribeStream = 2
const postStream = 3
const keepaliveMs = 20_000
const maxChatEventBytes = 256 * 1024

export type ChatItem =
  | { type: 'text'; text: string }
  | { type: 'image'; mime_type: string; data_base64: string }

export type Conversation = {
  /** Delivery outcome of the posted message, as the upstream queue understands it. */
  outcome: Outcome
  /** Muse's answer; empty when none arrived. */
  answer: string
  /** True when the answer finished before the deadline. */
  complete: boolean
}

export type ConverseOptions = {
  message: string
  items?: ChatItem[]
  /** Called once Muse acknowledged the post, before waiting for the answer. */
  onPosted?: (outcome: Outcome) => void
  answerTimeoutMs: number
  /** Called once, without waiting, when the answer is still unfinished at `slowAt` (epoch ms). */
  slowAt?: number
  onSlow?: () => void
  /** Called with the answer so far each time it grows, for live display. */
  onAnswer?: (answer: string) => void
  now?: () => number
}

function headers(extra: [string, string][] = []): [string, string][] {
  return [...extra, ['x-request-id', crypto.randomUUID()], ['x-app-id', 'musegadget']]
}

export async function converse(vm: Vm, nodeId: string, sessionId: string, options: ConverseOptions): Promise<Conversation> {
  if (!nodeId || !sideChatId.test(sessionId)) return { outcome: 'not_sent', answer: '', complete: false }
  const now = options.now ?? Date.now
  let outcome: Outcome = 'not_sent'
  let posted = false
  const report = (value: Outcome) => {
    outcome = value
    if (!posted) {
      posted = true
      options.onPosted?.(value)
    }
  }
  const tracker = new TurnTracker()
  try {
    return await withLink(vm, options.answerTimeoutMs + 30_000, async (socket, signal) => {
      const { write, read } = await openChannel(socket, signal)
      const registration = crypto.randomUUID()
      await write(requestEnvelope(controlStream, '/link-control', []))
      await write(bodyEnvelope(controlStream, controlMessage({
        type: 'req', id: registration, method: 'link.register',
        params: {
          node_id: nodeId, display_name: 'MuseKnock', platform: 'linux', version: '0.1.0',
          device_family: 'gadget', model_id: 'museknock', metadata: { model_name: 'MuseKnock' },
          is_wakeup_supported: false, commands_v2: {},
        },
      })))

      const control = new ControlMessages()
      const eventDecoder = new TextDecoder()
      const postDecoder = new TextDecoder('utf-8', { fatal: true })
      let line = ''
      let postBody = ''
      let postStatus: number | undefined
      let sentAt: number | undefined
      let lastKeepalive = now()
      let slowFired = false
      let shown = ''
      let pending: ReturnType<typeof read> | undefined
      const finish = (complete: boolean): Conversation => ({ outcome, answer: tracker.answer(), complete })

      while (true) {
        const t = now()
        if (sentAt !== undefined) {
          if (tracker.complete(t)) return finish(true)
          if (t - sentAt > options.answerTimeoutMs) return finish(false)
        }
        if (!slowFired && options.onSlow && options.slowAt !== undefined && t >= options.slowAt) {
          slowFired = true
          options.onSlow()
        }
        if (t - lastKeepalive >= keepaliveMs) {
          lastKeepalive = t
          await write(bodyEnvelope(controlStream, new Uint8Array(4)))
        }
        pending ??= read()
        const frame = await Promise.race([pending, new Promise<null>((r) => setTimeout(() => r(null), 500))])
        if (frame === null) continue
        pending = undefined
        if (frame.reset) throw new Error('Muse reset an active Link stream')

        if (frame.stream === controlStream) {
          if (frame.ended || (frame.status !== undefined && (frame.status < 200 || frame.status >= 300)))
            throw new Error('Muse closed the control stream')
          for (const reply of control.push(frame.body)) {
            if (reply.event === 'link.unpaired' || reply.event === 'node.unpaired') throw new Error('Device unpaired')
            if (reply.id !== registration || reply.method !== undefined) continue
            if (reply.error || reply.ok === false) throw new Error('Muse rejected gadget registration')
            await write(requestEnvelope(subscribeStream, '/chat/subscribe',
              headers([['Content-Type', 'application/json'], ['Accept', 'application/x-ndjson']]),
              new TextEncoder().encode(JSON.stringify({ session_id: sessionId }))))
          }
        } else if (frame.stream === subscribeStream) {
          if (frame.status !== undefined && sentAt === undefined && !posted && postStatus === undefined) {
            if (frame.status === 404) {
              report('side_chat_missing')
              return finish(false)
            }
            if (frame.status < 200 || frame.status >= 300) throw new Error('Side chat subscription failed')
            await post(write, nodeId, sessionId, options)
            // Retrying after this point could post twice.
            outcome = 'unknown'
            sentAt = now()
          }
          line += eventDecoder.decode(frame.body, { stream: !frame.ended })
          if (line.length > maxChatEventBytes && !line.includes('\n')) throw new Error('Muse chat event too large')
          let newline: number
          while ((newline = line.indexOf('\n')) >= 0) {
            const raw = line.slice(0, newline).trim()
            line = line.slice(newline + 1)
            if (raw) tracker.push(raw, now())
          }
          if (options.onAnswer && sentAt !== undefined) {
            const answer = tracker.answer()
            if (answer !== shown) {
              shown = answer
              options.onAnswer(answer)
            }
          }
          if (frame.ended) return finish(tracker.complete(Number.POSITIVE_INFINITY))
        } else if (frame.stream === postStream) {
          if (frame.status !== undefined) {
            postStatus = frame.status
            if (frame.status === 429) {
              report('not_sent')
              return finish(false)
            }
          }
          postBody += postDecoder.decode(frame.body, { stream: !frame.ended })
          if (postBody.length > 1024 * 1024) throw new Error('Invalid Muse response body')
          if (frame.ended) {
            if (postStatus === undefined || postStatus < 200 || postStatus >= 300) {
              report('unknown')
              return finish(false)
            }
            const ack: unknown = JSON.parse(postBody)
            const id = ack && typeof ack === 'object' && 'message_id' in ack ? ack.message_id : undefined
            report(typeof id === 'string' ? 'sent' : 'unknown')
            if (typeof id === 'string') tracker.acknowledge(id, now())
            else return finish(false)
          }
        }
      }
    })
  } catch {
    if (!posted) report(outcome)
    return { outcome, answer: tracker.answer(), complete: false }
  }
}

async function post(
  write: (envelope: Uint8Array) => Promise<void>,
  nodeId: string,
  sessionId: string,
  options: ConverseOptions,
) {
  const body: Record<string, unknown> = {
    message: options.message, output_modality: 'text', device_id: nodeId, session_id: sessionId,
  }
  // Muse reads only the items of a request that has any, so the text goes first as its own item.
  if (options.items?.length) body.items = [{ type: 'text', text: options.message }, ...options.items]
  const bytes = new TextEncoder().encode(JSON.stringify(body))
  const h = headers([['Content-Type', 'application/json']])
  if (bytes.length <= 64 * 1024) {
    await write(requestEnvelope(postStream, '/chat/stream', h, bytes))
    return
  }
  await write(requestEnvelope(postStream, '/chat/stream', h))
  for (let start = 0; start < bytes.length; start += 16 * 1024) {
    const end = Math.min(start + 16 * 1024, bytes.length)
    await write(bodyEnvelope(postStream, bytes.subarray(start, end), end === bytes.length))
  }
}
