// Phase 0.5 protocol probe (temporary). Subscribes to a side chat, posts one
// message (optionally with an image) and records the raw chat events Muse
// streams back, so the reply layer can be designed from real data.
import { openChannel, withLink, type Vm } from '../link/chat.ts'
import { bodyEnvelope, ControlMessages, controlMessage, requestEnvelope } from '../link/wire.ts'

const controlStream = 1
const subscribeStream = 2
const postStream = 3

export type ProbeInput = {
  message: string
  image?: { mimeType: string; base64: string }
  waitMs: number
  quietMs: number
  hold?: boolean
  keepalive?: boolean
}

export type ProbeEvent = { t: number; raw: string }

export type ProbeResult = {
  subscribeStatus?: number
  postStatus?: number
  postBody?: string
  postedAt?: number
  events: ProbeEvent[]
  endedBy: 'quiet_after_terminal' | 'timeout' | 'subscribe_ended' | 'error'
  error?: string
}

const terminal = /"(completed|failed|errored|cancelled|canceled)"/

function headers(extra: [string, string][] = []): [string, string][] {
  return [...extra, ['x-request-id', crypto.randomUUID()], ['x-app-id', 'musegadget']]
}

export function probeSideChat(vm: Vm, nodeId: string, sessionId: string, input: ProbeInput) {
  return withLink(vm, input.waitMs + 20_000, async (socket, signal) => {
    const result: ProbeResult = { events: [], endedBy: 'timeout' }
    const start = Date.now()
    try {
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
      const decoder = new TextDecoder()
      const postDecoder = new TextDecoder()
      let line = ''
      let postBody = ''
      let posted = false
      let terminalAt: number | undefined
      let lastEventAt = Date.now()

      const post = async () => {
        const body: Record<string, unknown> = {
          message: input.message, output_modality: 'text', device_id: nodeId, session_id: sessionId,
        }
        if (input.image) {
          body.items = [
            { type: 'text', text: input.message },
            { type: 'image', mime_type: input.image.mimeType, data_base64: input.image.base64 },
          ]
        }
        const bytes = new TextEncoder().encode(JSON.stringify(body))
        const h = headers([['Content-Type', 'application/json']])
        if (bytes.length <= 64 * 1024) {
          await write(requestEnvelope(postStream, '/chat/stream', h, bytes))
        } else {
          await write(requestEnvelope(postStream, '/chat/stream', h))
          for (let s = 0; s < bytes.length; s += 16 * 1024) {
            const e = Math.min(s + 16 * 1024, bytes.length)
            await write(bodyEnvelope(postStream, bytes.subarray(s, e), e === bytes.length))
          }
        }
        posted = true
        result.postedAt = Date.now() - start
      }

      // Read with a deadline so quiet periods can end the probe.
      let pending: ReturnType<typeof read> | undefined
      let lastKeepalive = Date.now()
      while (true) {
        const now = Date.now()
        if (now - start > input.waitMs) { result.endedBy = 'timeout'; break }
        if (!input.hold && terminalAt !== undefined && now - lastEventAt > input.quietMs) {
          result.endedBy = 'quiet_after_terminal'; break
        }
        if (input.keepalive && now - lastKeepalive > 20_000) {
          lastKeepalive = now
          await write(bodyEnvelope(controlStream, new Uint8Array(4)))
        }
        pending ??= read()
        const frame = await Promise.race([
          pending,
          new Promise<null>((r) => setTimeout(() => r(null), 500)),
        ])
        if (frame === null) continue
        pending = undefined
        if (frame.reset) throw new Error('stream ' + frame.stream + ' reset')

        if (frame.stream === controlStream) {
          for (const reply of control.push(frame.body)) {
            if (reply.id !== registration || reply.method !== undefined) continue
            if (reply.error || reply.ok === false) throw new Error('Muse rejected gadget registration')
            await write(requestEnvelope(subscribeStream, '/chat/subscribe',
              headers([['Content-Type', 'application/json'], ['Accept', 'application/x-ndjson']]),
              new TextEncoder().encode(JSON.stringify({ session_id: sessionId }))))
          }
        } else if (frame.stream === subscribeStream) {
          if (frame.status !== undefined && result.subscribeStatus === undefined) {
            result.subscribeStatus = frame.status
            if (frame.status < 200 || frame.status >= 300) throw new Error('subscribe HTTP ' + frame.status)
            if (!posted) await post()
          }
          line += decoder.decode(frame.body, { stream: !frame.ended })
          let nl: number
          while ((nl = line.indexOf('\n')) >= 0) {
            const raw = line.slice(0, nl).trim()
            line = line.slice(nl + 1)
            if (!raw) continue
            lastEventAt = Date.now()
            if (result.events.length < 400) result.events.push({ t: lastEventAt - start, raw: raw.slice(0, 4000) })
            if (raw.includes('task.status') && terminal.test(raw)) terminalAt = lastEventAt
          }
          if (frame.ended) { result.endedBy = 'subscribe_ended'; break }
        } else if (frame.stream === postStream) {
          if (frame.status !== undefined) result.postStatus = frame.status
          postBody += postDecoder.decode(frame.body, { stream: !frame.ended })
          if (frame.ended) result.postBody = postBody.slice(0, 4000)
        }
      }
    } catch (error) {
      result.endedBy = 'error'
      result.error = error instanceof Error ? error.message : String(error)
    }
    return result
  })
}
