// Rich UI layer (spec 8.4 and 10.2/10.3): `line-ui` blocks and tool input to
// Flex / Location / Quick Reply message objects. Shared by the reply layer and MCP tools.
import { z } from 'zod'
import type { LineMessage } from './api.ts'
import { maxMessages, quickReply, quickReplyInput, splitText, type QuickReplyInput } from './send.ts'

const uri = z.string().max(1000).regex(/^(https?:\/\/|tel:|line:\/\/)\S+$/, 'Use an http(s), tel: or line:// URI')

export const cardInput = z.object({
  title: z.string().trim().min(1).max(100),
  description: z.string().trim().max(500).optional(),
  imageUrl: z.string().max(2000).regex(/^https:\/\/\S+$/, 'imageUrl must be https').optional(),
  actions: z
    .array(z.object({
      type: z.enum(['message', 'uri']),
      label: z.string().trim().min(1).max(20),
      value: z.string().min(1).max(1000),
    }).refine((a) => a.type === 'message' ? a.value.length <= 300 : uri.safeParse(a.value).success, {
      message: 'message actions take ≤ 300 chars; uri actions take an http(s), tel: or line:// URI',
    }))
    .max(4)
    .default([]),
})

export const cardsInput = z.array(cardInput).min(1).max(10)
export type CardInput = z.infer<typeof cardInput>

export const locationInput = z.object({
  title: z.string().trim().min(1).max(100),
  address: z.string().trim().min(1).max(100),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
})
export type LocationInput = z.infer<typeof locationInput>

function bubble(card: CardInput) {
  const body = [
    { type: 'text', text: card.title, weight: 'bold', size: 'lg', wrap: true },
    ...(card.description ? [{ type: 'text', text: card.description, size: 'sm', color: '#555555', wrap: true, margin: 'md' }] : []),
  ]
  return {
    type: 'bubble',
    ...(card.imageUrl
      ? { hero: { type: 'image', url: card.imageUrl, size: 'full', aspectRatio: '20:13', aspectMode: 'cover' } }
      : {}),
    body: { type: 'box', layout: 'vertical', contents: body },
    ...(card.actions.length
      ? {
          footer: {
            type: 'box', layout: 'vertical', spacing: 'sm',
            contents: card.actions.map((a) => ({
              type: 'button', style: 'link', height: 'sm',
              action: a.type === 'message'
                ? { type: 'message', label: a.label, text: a.value }
                : { type: 'uri', label: a.label, uri: a.value },
            })),
          },
        }
      : {}),
  }
}

export function cardsMessage(cards: CardInput[]): LineMessage {
  const altText = (cards.length > 1 ? `${cards[0].title} 等 ${cards.length} 張卡片` : cards[0].title).slice(0, 400)
  return {
    type: 'flex',
    altText,
    contents: cards.length === 1 ? bubble(cards[0]) : { type: 'carousel', contents: cards.map(bubble) },
  }
}

export function locationMessage(location: LocationInput): LineMessage {
  return { type: 'location', ...location }
}

/** Puts the Quick Reply on the last message, as LINE shows it only there. */
export function withQuickReply(messages: LineMessage[], items?: QuickReplyInput): LineMessage[] {
  if (!items?.length || !messages.length) return messages
  const out = messages.map((m) => ({ ...m }))
  out[out.length - 1].quickReply = quickReply(items)
  return out
}

const block = z.discriminatedUnion('type', [
  z.object({ type: z.literal('cards'), cards: cardsInput, quickReply: quickReplyInput.optional() }),
  z.object({ type: z.literal('location') }).merge(locationInput),
  z.object({ type: z.literal('quickReply'), quickReply: quickReplyInput }),
])

const fence = /```line-ui[ \t]*\r?\n([\s\S]*?)\r?\n?```/g

/**
 * Turns an answer into LINE messages (spec 8.4). Valid `line-ui` blocks become Flex /
 * Location / Quick Reply; invalid blocks stay in the text as they are. Text comes first,
 * then rich messages, within the 5-message limit; Quick Reply goes on the last message.
 */
export function answerMessages(answer: string): LineMessage[] {
  const rich: LineMessage[] = []
  let quick: QuickReplyInput | undefined
  const text = answer.replace(fence, (whole, json: string) => {
    let parsed: z.infer<typeof block>
    try {
      const result = block.safeParse(JSON.parse(json))
      if (!result.success) return whole
      parsed = result.data
    } catch {
      return whole
    }
    if (parsed.type === 'cards') {
      rich.push(cardsMessage(parsed.cards))
      if (parsed.quickReply) quick = parsed.quickReply
    } else if (parsed.type === 'location') {
      const { type: _type, ...location } = parsed
      rich.push(locationMessage(location))
    } else {
      quick = parsed.quickReply
    }
    return ''
  }).replace(/\n{3,}/g, '\n\n').trim()

  const keptRich = rich.slice(0, maxMessages - (text ? 1 : 0))
  const textSlots = maxMessages - keptRich.length
  const messages: LineMessage[] = [
    ...(text ? splitText(text, textSlots).map((chunk) => ({ type: 'text', text: chunk })) : []),
    ...keptRich,
  ]
  if (!messages.length) return []
  return withQuickReply(messages, quick)
}

/** Sent once to a side chat when it is first bound, so Muse knows about `line-ui` (spec 7.2). */
export const lineUiGuide = `[MuseKnock 說明] 這個對話已連到 LINE。你的回答會由 MuseKnock 自動送回 LINE，請直接用一般文字回答。
需要卡片、地點或快速回覆按鈕時，可以在回答中加入 line-ui 區塊（JSON，一個區塊一種）：

\`\`\`line-ui
{"type":"cards","cards":[{"title":"標題","description":"說明","imageUrl":"https://…","actions":[{"type":"uri","label":"開啟","value":"https://…"},{"type":"message","label":"選這個","value":"我選這個"}]}]}
\`\`\`

\`\`\`line-ui
{"type":"location","title":"地點名稱","address":"地址","latitude":25.0339,"longitude":121.5645}
\`\`\`

\`\`\`line-ui
{"type":"quickReply","quickReply":[{"label":"好","text":"好"},{"label":"不要","text":"不要"}]}
\`\`\`

規則：卡片 1–10 張、每張按鈕最多 4 個、按鈕文字 20 字內、圖片網址必須是 https；快速回覆最多 13 個。區塊格式錯誤時會原樣當文字送出。說明到此為止，不需要回應說明本身，請回答以下 LINE 傳來的訊息。`
