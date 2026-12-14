import { HTTPException } from 'hono/http-exception'
import { z } from 'zod'
import { parseJson, verifyHmac, type ProviderDelivery } from '../provider.ts'
import { inbox, type WorkerEnv } from '../webhook.ts'
import { lineApi } from '../line/api.ts'
import { routeEvents, twoWay } from '../line/inbound.ts'
import { relayGroups } from '../line/groups.ts'

const webhook = z.object({
  events: z.array(
    z.object({
      webhookEventId: z.string().regex(/^[!-~]{1,128}$/),
      replyToken: z.string().optional(),
      type: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/),
      timestamp: z.number().optional(),
      source: z
        .object({
          type: z.string(),
          userId: z.string().optional(),
          groupId: z.string().optional(),
          roomId: z.string().optional(),
        })
        .optional(),
      message: z
        .object({
          id: z.string(),
          type: z.string(),
          text: z.string().optional(),
          quoteToken: z.string().optional(),
          quotedMessageId: z.string().optional(),
          fileName: z.string().optional(),
          fileSize: z.number().optional(),
          title: z.string().max(1000).optional(),
          address: z.string().max(1000).optional(),
          latitude: z.number().optional(),
          longitude: z.number().optional(),
          mention: z
            .object({
              mentionees: z.array(
                z.object({
                  index: z.number().int().nonnegative(),
                  length: z.number().int().nonnegative(),
                  type: z.string(),
                  isSelf: z.boolean().optional(),
                }),
              ),
            })
            .optional(),
        })
        .optional(),
      postback: z.object({ data: z.string() }).optional(),
      unsend: z.object({ messageId: z.string().min(1).max(128) }).optional(),
    }),
  ),
})

export async function line(
  request: Request,
  env: WorkerEnv['Bindings'],
): Promise<ProviderDelivery> {
  const secret = env.LINE_CHANNEL_SECRET
  if (!secret) throw new HTTPException(503, { message: 'Configure LINE_CHANNEL_SECRET first' })
  const signature = request.headers.get('X-Line-Signature') ?? ''
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature)) {
    throw new HTTPException(401, { message: 'Invalid LINE signature' })
  }
  const body = await request.arrayBuffer()
  const digest = Uint8Array.from(atob(signature), (char) => char.charCodeAt(0))
  if (!(await verifyHmac('SHA-256', secret, body, digest))) {
    throw new HTTPException(401, { message: 'Invalid LINE signature' })
  }

  const parsed = webhook.safeParse(parseJson(body))
  if (!parsed.success) throw new HTTPException(400, { message: 'Invalid LINE event batch' })
  const retractedMessageIds = parsed.data.events.flatMap((event) =>
    event.type === 'unsend' && event.unsend ? [event.unsend.messageId] : [],
  )
  if (twoWay(env)) {
    const { relayed, commands, groupCandidates, retrievals, leftGroups, groupContext, groupFiles } = routeEvents(env, parsed.data.events, Date.now())
    if (retractedMessageIds.length) await inbox(env).lineRetracted(retractedMessageIds)
    for (const event of parsed.data.events) {
      if (event.type === 'messageEdited' && event.source?.type === 'group' && event.message?.type === 'text' && event.message.text !== undefined) {
        await inbox(env).lineEdited(event.message.id, event.message.text)
      }
    }
    for (const file of groupFiles) await inbox(env).lineGroupFile(file)
    for (const groupId of leftGroups) await inbox(env).lineGroupLeft(groupId)
    const origin = new URL(request.url).origin
    for (const command of commands) await inbox(env).runLineCommand({ ...command, origin })
    for (const retrieval of retrievals) await inbox(env).retrieveLineAnswer(retrieval)
    const routed = [...relayed, ...(await relayGroups(env, groupCandidates, groupContext, (items, context) => inbox(env).admitGroupMessages(items, context)))]
    await Promise.all(
      [...new Set(routed.flatMap((event) => (event.loadingFor ? [event.loadingFor] : [])))].map((chatId) =>
        // The loading animation is cosmetic: never let it fail the webhook.
        (async () => lineApi(env).loading(chatId, 60))().catch(() => {}),
      ),
    )
    return {
      retractedMessageIds,
      events: routed.map(({ loadingFor: _loadingFor, ...event }) => event),
      response: new Response(null),
    }
  }
  return {
    retractedMessageIds: parsed.data.events.flatMap((event) =>
      event.type === 'unsend' && event.unsend ? [event.unsend.messageId] : [],
    ),
    events: parsed.data.events.map(({ webhookEventId, replyToken: _replyToken, ...event }) => {
      // Quote tokens are a reply capability, like replyToken: never forwarded upstream-style.
      const { quoteToken: _quoteToken, ...message } = event.message ?? {}
      return {
        key: webhookEventId,
        messageId: event.type === 'message' ? event.message?.id : undefined,
        type: event.type.toLowerCase(),
        text: JSON.stringify(event.message ? { ...event, message } : event),
      }
    }),
    response: new Response(null),
  }
}
