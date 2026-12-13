import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lineApi, withQuote, type LineMessage } from '../src/line/api.ts'
import { routeEvents } from '../src/line/inbound.ts'

const owner = 'U' + 'a'.repeat(32)
const group = 'C' + 'c'.repeat(32)

test('withQuote marks only the first quotable message', () => {
  const flex: LineMessage = { type: 'flex', altText: 'x', contents: {} }
  const text: LineMessage = { type: 'text', text: 'a' }
  assert.deepEqual(withQuote([flex, text, text], 'q1'), [flex, { ...text, quoteToken: 'q1' }, text])
  assert.deepEqual(withQuote([flex], 'q1'), [flex])
  assert.deepEqual(withQuote([text], undefined), [text])
  assert.deepEqual(withQuote([{ type: 'location', title: 't' }, { type: 'sticker', packageId: '1', stickerId: '2' }], 'q'),
    [{ type: 'location', title: 't' }, { type: 'sticker', packageId: '1', stickerId: '2', quoteToken: 'q' }])
})

test('the quote token travels from the webhook into the envelope (1:1 and group)', () => {
  const routed = routeEvents({ LINE_OWNER_USER_ID: owner }, [
    { type: 'message', webhookEventId: 'E1', replyToken: 'r1', source: { type: 'user', userId: owner },
      message: { type: 'text', id: 'm1', text: 'hi', quoteToken: 'q-one' } },
    { type: 'message', webhookEventId: 'E2', replyToken: 'r2', source: { type: 'group', groupId: group, userId: owner },
      message: { type: 'text', id: 'm2', text: '@Muse hi', quoteToken: 'q-two',
        mention: { mentionees: [{ index: 0, length: 5, type: 'user', isSelf: true }] } } },
  ], 1)
  assert.equal(JSON.parse(routed.relayed[0].text).quoteToken, 'q-one')
  assert.equal(routed.groupCandidates[0].quoteToken, 'q-two')
})

test('a quote LINE refuses is retried once without it; other failures are not retried', async (t) => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  const bodies: any[] = []
  const keys: (string | null)[] = []
  const refuseQuote = true
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    bodies.push(body)
    keys.push(new Headers(init.headers).get('X-Line-Retry-Key'))
    const quoted = body.messages.some((m: any) => 'quoteToken' in m)
    if (quoted && refuseQuote) return new Response('{"message":"invalid quote token"}', { status: 400 })
    return new Response('{}', { status: 200 })
  }) as typeof fetch
  const api = lineApi({ LINE_CHANNEL_ACCESS_TOKEN: 't' })
  const msgs = withQuote([{ type: 'text', text: 'answer' }], 'q')

  await api.reply('rt', msgs)
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0].messages[0].quoteToken, 'q')
  assert.equal('quoteToken' in bodies[1].messages[0], false)

  bodies.length = 0
  keys.length = 0
  await api.push(group, msgs, 'key-1')
  assert.equal(bodies.length, 2)
  assert.equal(keys[0], 'key-1')
  assert.notEqual(keys[1], 'key-1')

  // Without a quote, a 400 is a real failure (e.g. an expired reply token): no retry.
  bodies.length = 0
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)))
    return new Response('{"message":"Invalid reply token"}', { status: 400 })
  }) as typeof fetch
  await assert.rejects(api.reply('rt', [{ type: 'text', text: 'x' }]))
  assert.equal(bodies.length, 1)
})
