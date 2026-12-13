import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerMessages, cardsInput, cardsMessage, locationMessage } from '../src/line/ui.ts'
import { routeEvents, type LineEvent } from '../src/line/inbound.ts'
import { imageLimit, imageRelay, imageText, tooLargeText, unsupportedText, unavailableText } from '../src/line/image.ts'

const card = { title: '台北 101', description: '觀景台', imageUrl: 'https://example.com/a.jpg', actions: [
  { type: 'uri' as const, label: '官網', value: 'https://www.taipei-101.com.tw' },
  { type: 'message' as const, label: '選這個', value: '我選 101' },
] }

test('cardsMessage builds a bubble or a carousel with hero, body and buttons', () => {
  const one = cardsMessage([card]) as any
  assert.equal(one.type, 'flex')
  assert.equal(one.altText, '台北 101')
  assert.equal(one.contents.type, 'bubble')
  assert.equal(one.contents.hero.url, card.imageUrl)
  assert.deepEqual(one.contents.footer.contents.map((b: any) => b.action), [
    { type: 'uri', label: '官網', uri: 'https://www.taipei-101.com.tw' },
    { type: 'message', label: '選這個', text: '我選 101' },
  ])
  const many = cardsMessage([card, { title: 'B', actions: [] }]) as any
  assert.equal(many.contents.type, 'carousel')
  assert.equal(many.altText, '台北 101 等 2 張卡片')
  assert.equal(many.contents.contents[1].footer, undefined)
})

test('cardsInput rejects http images and bad uri actions', () => {
  assert.equal(cardsInput.safeParse([{ ...card, imageUrl: 'http://x/a.jpg' }]).success, false)
  assert.equal(cardsInput.safeParse([{ ...card, actions: [{ type: 'uri', label: 'x', value: 'javascript:alert(1)' }] }]).success, false)
  assert.equal(cardsInput.safeParse([card]).success, true)
})

test('answerMessages converts line-ui blocks and keeps invalid ones as text', () => {
  const answer = [
    '推薦這兩個地方：',
    '```line-ui', JSON.stringify({ type: 'cards', cards: [card] }), '```',
    '```line-ui', JSON.stringify({ type: 'location', title: '台北 101', address: '信義路五段 7 號', latitude: 25.0339, longitude: 121.5645 }), '```',
    '```line-ui', JSON.stringify({ type: 'quickReply', quickReply: [{ label: '更多', text: '還有呢' }] }), '```',
  ].join('\n')
  const messages = answerMessages(answer) as any[]
  assert.deepEqual(messages.map((m) => m.type), ['text', 'flex', 'location'])
  assert.equal(messages[0].text, '推薦這兩個地方：')
  assert.equal(messages[2].latitude, 25.0339)
  assert.equal(messages[2].quickReply.items[0].action.text, '還有呢')
  assert.equal(messages[0].quickReply, undefined)

  const broken = '看看\n```line-ui\n{"type":"cards",\n```'
  assert.deepEqual(answerMessages(broken), [{ type: 'text', text: broken }])
  const wrong = '```line-ui\n{"type":"cards","cards":[]}\n```'
  assert.deepEqual(answerMessages(wrong), [{ type: 'text', text: wrong }])
  assert.deepEqual(answerMessages('純文字'), [{ type: 'text', text: '純文字' }])
})

test('answerMessages keeps rich messages within five messages', () => {
  const blocks = Array.from({ length: 7 }, (_, i) =>
    '```line-ui\n' + JSON.stringify({ type: 'location', title: `L${i}`, address: 'a', latitude: 1, longitude: 1 }) + '\n```').join('\n')
  const messages = answerMessages('前言\n' + blocks) as any[]
  assert.equal(messages.length, 5)
  assert.deepEqual(messages.map((m) => m.type), ['text', 'location', 'location', 'location', 'location'])
  assert.deepEqual(locationMessage({ title: 't', address: 'a', latitude: 1, longitude: 2 }),
    { type: 'location', title: 't', address: 'a', latitude: 1, longitude: 2 })
})

test('imageRelay forwards small images and explains the rest', async (t) => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const env = { LINE_CHANNEL_ACCESS_TOKEN: 'x' }
  const serve = (body: BodyInit | null, headers: Record<string, string>, status = 200) => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      assert.match(String(input), /^https:\/\/api-data\.line\.me\/v2\/bot\/message\/m1\/content$/)
      return new Response(body, { status, headers })
    }) as typeof fetch
  }
  serve(new Uint8Array([1, 2, 3]), { 'Content-Type': 'image/png' })
  assert.deepEqual(await imageRelay(env, 'm1'), {
    message: imageText, items: [{ type: 'image', mime_type: 'image/png', data_base64: 'AQID' }],
  })
  serve(new Uint8Array(imageLimit + 1), { 'Content-Type': 'image/jpeg' })
  assert.deepEqual(await imageRelay(env, 'm1'), { message: tooLargeText })
  serve(new Uint8Array(3), { 'Content-Type': 'image/heic' })
  assert.deepEqual(await imageRelay(env, 'm1'), { message: unsupportedText })
  serve('gone', { 'Content-Type': 'text/plain' }, 404)
  assert.deepEqual(await imageRelay(env, 'm1'), { message: unavailableText })
})

test('1:1 images from the owner are routed with only the message ID; others are ignored', () => {
  const owner = 'U' + 'a'.repeat(32)
  const image = (userId: string, id: string) => ({
    type: 'message', webhookEventId: 'E' + id, replyToken: 'rt', source: { type: 'user', userId },
    message: { type: 'image', id },
  })
  const routed = routeEvents({ LINE_OWNER_USER_ID: owner }, [image(owner, 'm1'), image('U' + 'b'.repeat(32), 'm2')], 1)
  assert.equal(routed.relayed.length, 1)
  assert.equal(routed.relayed[0].loadingFor, owner)
  const envelope = JSON.parse(routed.relayed[0].text)
  assert.deepEqual(envelope.image, { messageId: 'm1' })
  assert.equal(envelope.relay, '')
})

test('1:1 locations from the owner become text for Muse; groups, strangers and bad coordinates are ignored', () => {
  const owner = 'U' + 'a'.repeat(32)
  const group = 'C' + 'c'.repeat(32)
  const location = (source: LineEvent['source'], id: string, extra: Partial<NonNullable<LineEvent['message']>>): LineEvent => ({
    type: 'message', webhookEventId: 'E' + id, replyToken: 'rt', source,
    message: { type: 'location', id, ...extra },
  })
  const full = { title: '台北101', address: '台北市信義區信義路五段7號', latitude: 25.0339639, longitude: 121.5644722 }
  const routed = routeEvents({ LINE_OWNER_USER_ID: owner }, [
    location({ type: 'user', userId: owner }, 'm1', full),
    location({ type: 'user', userId: owner }, 'm2', { latitude: 25, longitude: 121.5 }),
    location({ type: 'user', userId: owner }, 'm3', { title: 'no coords' }),
    location({ type: 'user', userId: owner }, 'm3b', { latitude: 91, longitude: 0 }),
    location({ type: 'user', userId: 'U' + 'b'.repeat(32) }, 'm4', full),
    location({ type: 'group', groupId: group, userId: owner }, 'm5', full),
  ], 1)
  assert.equal(routed.relayed.length, 2)
  assert.equal(routed.groupCandidates.length, 0)
  assert.equal(routed.relayed[0].loadingFor, owner)
  assert.equal(JSON.parse(routed.relayed[0].text).relay,
    '[LINE 1對1] 使用者分享了位置\n名稱：台北101\n地址：台北市信義區信義路五段7號\n座標：25.0339639, 121.5644722')
  assert.equal(JSON.parse(routed.relayed[1].text).relay, '[LINE 1對1] 使用者分享了位置\n座標：25, 121.5')
})
