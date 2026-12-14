import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { sentMessageIds } from '../src/line/api.ts'
import { groupRelay } from '../src/line/groups.ts'
import { routeEvents, type LineEvent } from '../src/line/inbound.ts'
import { botMessageLifetime, groupContext, LineState, type Sql } from '../src/line/state.ts'
import { connect } from './mcp-client.ts'
import { startConfiguredWorker } from './worker.ts'

const owner = 'U' + 'a'.repeat(32)
const friend = 'U' + 'b'.repeat(32)
const group = 'C' + 'c'.repeat(32)
const other = 'C' + 'd'.repeat(32)
const secrets = { LINE_CHANNEL_ACCESS_TOKEN: 'line-access-token', LINE_OWNER_USER_ID: owner, LINE_CHANNEL_SECRET: 'line-channel-key' }

function memorySql(): Sql {
  const db = new DatabaseSync(':memory:')
  return {
    exec(query: string, ...bindings: any[]) {
      if (query.includes('CREATE TABLE')) {
        db.exec(query)
        return { toArray: () => [] }
      }
      const rows = db.prepare(query).all(...bindings) as any[]
      return { toArray: () => rows }
    },
  }
}

test('sent message IDs are read as exact strings, beyond 2^53', () => {
  assert.deepEqual(sentMessageIds('{"sentMessages":[{"id":461230966842064897,"quoteToken":"q"},{"id":"461230966842064898"}]}'),
    ['461230966842064897', '461230966842064898'])
  assert.deepEqual(sentMessageIds('{}'), [])
  assert.deepEqual(sentMessageIds(''), [])
})

test('context: earlier messages only, newest 15 within 15 minutes, oldest first; disallow clears it', () => {
  const state = new LineState(memorySql())
  const add = (id: string, at: number, text = id) => state.addContext({ groupId: group, userId: friend, messageId: id, text, at })
  add('old', 0)
  for (let i = 1; i <= 20; i++) add('m' + i, groupContext.windowMs - 1000 + i)
  add('mine', groupContext.windowMs + 100)
  add('later', groupContext.windowMs + 200)
  state.addContext({ groupId: other, userId: friend, messageId: 'x', text: 'other group', at: groupContext.windowMs })
  add('m1', 999_999, 'duplicate ignored')
  const now = groupContext.windowMs + 300
  const before = state.contextBefore(group, 'mine', now)
  assert.equal(before.length, groupContext.maxMessages)
  assert.deepEqual(before.map((r) => r.text), Array.from({ length: 15 }, (_, i) => 'm' + (i + 6)))
  state.addContext({ groupId: group, userId: '', messageId: 'long', text: 'x'.repeat(900), at: now })
  assert.equal(state.contextBefore(group, 'none', now).at(-1)!.text.length, groupContext.maxChars)

  state.allowGroup(group, '家人', owner, 0)
  state.recordBotMessages(group, ['123456789012345678901'], 0)
  assert.equal(state.isBotMessage(group, '123456789012345678901'), true)
  assert.equal(state.isBotMessage(other, '123456789012345678901'), false)
  state.disallowGroup(group)
  assert.deepEqual(state.contextBefore(group, 'none', now), [])
  assert.equal(state.isBotMessage(group, '123456789012345678901'), false)

  state.recordBotMessages(other, ['7'], 0)
  state.prune(botMessageLifetime + 1)
  assert.equal(state.isBotMessage(other, '7'), false)
})

test('group text becomes context; replies to a message become candidates without a mention', () => {
  const ev = (id: string, message: object, userId = friend): LineEvent => ({
    type: 'message', webhookEventId: 'E' + id, replyToken: 'r' + id,
    source: { type: 'group', groupId: group, userId }, message: { type: 'text', id, ...message } as any,
  })
  const routed = routeEvents({ LINE_OWNER_USER_ID: owner }, [
    ev('1', { text: '週六去陽明山' }),
    ev('2', { text: '好啊', quotedMessageId: '461230966842064897' }),
    ev('3', { text: '@Muse 上面那個呢', mention: { mentionees: [{ index: 0, length: 5, type: 'user', isSelf: true }] } }),
    ev('4', { text: '/help' }, owner),
    ev('5', { text: '取回回答' }),
    ev('6', { text: 'bad', quotedMessageId: 'not-a-number' }),
  ], 1)
  assert.deepEqual(routed.groupContext.map((c) => c.text), ['週六去陽明山', '好啊', '上面那個呢', 'bad'])
  assert.deepEqual(routed.groupCandidates.map((c) => [c.messageId, c.mentioned, c.quotedMessageId]), [
    ['2', false, '461230966842064897'],
    ['3', true, undefined],
  ])
})

test('relay text puts the context before the question', () => {
  assert.equal(groupRelay('家人', '小明', '上面那個呢', [{ speaker: '小華', text: '週六去陽明山' }]),
    '[LINE 群組「家人」最近的對話，供參考]\n小華：週六去陽明山\n---\n[LINE 群組「家人」] 小明：上面那個呢')
  assert.equal(groupRelay('家人', '小明', 'hi'), '[LINE 群組「家人」] 小明：hi')
})

test('in an allowed group, replying to the bot triggers Muse with context; unallowed groups store nothing', async (t) => {
  const botId = '461230966842064897'
  const worker = await startConfiguredWorker((async (request: Request) => {
    const url = new URL(request.url)
    if (url.pathname.endsWith('/summary')) return Response.json({ groupName: '家人' })
    if (url.pathname.endsWith('/members/count')) return Response.json({ count: 3 })
    if (url.pathname === `/v2/bot/group/${group}/member/${friend}`) return Response.json({ displayName: '小明' })
    if (url.pathname.includes('/member/')) return Response.json({ displayName: '主人' })
    if (url.pathname === '/v2/bot/message/quota/consumption') return Response.json({ totalUsage: 0 })
    if (url.pathname === '/v2/bot/message/push') {
      return new Response(`{"sentMessages":[{"id":${botId},"quoteToken":"qq"}]}`, { headers: { 'Content-Type': 'application/json' } })
    }
    return Response.json({})
  }) as any, secrets)
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())

  let n = 0
  async function say(groupId: string, userId: string, text: string, extra: object = {}) {
    const body = JSON.stringify({ events: [{
      type: 'message', webhookEventId: 'E' + ++n, replyToken: 'rt' + n,
      source: { type: 'group', groupId, userId }, message: { type: 'text', id: String(1000 + n), text, ...extra },
    }] })
    const signature = createHmac('sha256', secrets.LINE_CHANNEL_SECRET).update(body).digest('base64')
    const response = await fetch(new URL('/v1/hooks/line', worker.url), {
      method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Line-Signature': signature },
    })
    assert.equal(response.status, 200)
  }
  const relays = async () => (await worker.storedEvents()).map((r) => JSON.parse(r.text).relay as string)

  // Before /allow-group nothing is kept: a reply later sees no context from this time.
  await say(group, friend, '還沒許可時說的話')
  await say(group, owner, '/allow-group')
  // A reply to an unknown message (not the bot's) does not trigger.
  await say(group, friend, '回覆別人', { quotedMessageId: '42' })
  assert.deepEqual(await relays(), [])

  assert.equal((await admin.callTool({ name: 'send_line_message', arguments: { to: '家人', text: '週六要去哪？' } })).isError, undefined)
  await say(group, owner, '陽明山如何')
  await say(group, friend, '好主意，那天氣呢', { quotedMessageId: botId })
  const [relay] = await relays()
  assert.equal(relay, [
    '[LINE 群組「家人」最近的對話，供參考]',
    '小明：回覆別人',
    '主人：陽明山如何',
    '---',
    '[LINE 群組「家人」] 小明：好主意，那天氣呢',
  ].join('\n'))
  assert.ok(!relay.includes('還沒許可'))
})
