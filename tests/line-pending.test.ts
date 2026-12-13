import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { routeEvents } from '../src/line/inbound.ts'
import { planRetrieve, slowAt } from '../src/line/pending.ts'
import { LineState, pendingLifetime, type Sql } from '../src/line/state.ts'
import { startConfiguredWorker } from './worker.ts'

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

const owner = 'U' + 'a'.repeat(32)
const group = 'C' + 'c'.repeat(32)

test('the slow notice goes out 5 s before the Reply window closes', () => {
  assert.equal(slowAt(1_000, 50_000), 46_000)
  assert.equal(slowAt(1_000, 1_000), 1_500)
})

test('pending answers: writing, ready oldest first, dropped after retrieval and after 24 h', () => {
  const state = new LineState(memorySql())
  assert.deepEqual(planRetrieve(state.pendingFor(owner)), { kind: 'nothing' })
  state.startPending('E1', owner, 1)
  assert.deepEqual(planRetrieve(state.pendingFor(owner)), { kind: 'writing' })
  state.startPending('E2', owner, 2)
  state.finishPending('E2', [{ type: 'text', text: 'second' }], 3)
  assert.deepEqual(planRetrieve(state.pendingFor(owner)),
    { kind: 'answer', eventId: 'E2', messages: [{ type: 'text', text: 'second' }], more: true })
  state.finishPending('E1', [{ type: 'text', text: 'first' }], 4)
  assert.equal((planRetrieve(state.pendingFor(owner)) as any).eventId, 'E1')
  state.dropPending('E1')
  assert.deepEqual(planRetrieve(state.pendingFor(owner)),
    { kind: 'answer', eventId: 'E2', messages: [{ type: 'text', text: 'second' }], more: false })
  assert.deepEqual(state.pendingFor(group), [])
  state.prune(2 + pendingLifetime + 1)
  assert.deepEqual(state.pendingFor(owner), [])
})

test('「取回回答」 is intercepted for the owner and in groups, and never relayed', () => {
  const event = (source: { type: string; userId?: string; groupId?: string }, text: string, id: string) => ({
    type: 'message', webhookEventId: id, replyToken: 'rt-' + id, source, message: { type: 'text', id, text },
  })
  const routed = routeEvents({ LINE_OWNER_USER_ID: owner }, [
    event({ type: 'user', userId: owner }, ' 取回回答 ', 'A'),
    event({ type: 'user', userId: 'U' + 'b'.repeat(32) }, '取回回答', 'B'),
    event({ type: 'group', groupId: group, userId: 'U' + 'b'.repeat(32) }, '取回回答', 'C'),
    event({ type: 'user', userId: owner }, '取回回答吧', 'D'),
  ], 9)
  assert.deepEqual(routed.retrievals, [
    { eventId: 'A', chatId: owner, chatType: 'user', replyToken: 'rt-A', receivedAt: 9 },
    { eventId: 'C', chatId: group, chatType: 'group', replyToken: 'rt-C', receivedAt: 9 },
  ])
  assert.deepEqual(routed.relayed.map((r) => r.key), ['D'])
  assert.equal(routed.groupCandidates.length, 0)
})

test('with nothing pending, the owner hears so and groups stay quiet', async (t) => {
  const secrets = { LINE_CHANNEL_ACCESS_TOKEN: 'x', LINE_OWNER_USER_ID: owner, LINE_CHANNEL_SECRET: 'line-channel-key' }
  const replies: any[] = []
  const outbound = async (request: Request) => {
    const url = new URL(request.url)
    if (url.pathname === '/v2/bot/message/reply') replies.push(await request.json())
    if (url.pathname.endsWith('/summary')) return Response.json({ groupName: '家人' })
    return Response.json({})
  }
  const worker = await startConfiguredWorker(outbound as any, secrets)
  t.after(() => worker.close())
  let n = 0
  async function say(text: string, source: object) {
    const body = JSON.stringify({ events: [{
      type: 'message', webhookEventId: 'E' + ++n, replyToken: 'rt' + n, source, message: { type: 'text', id: 'm' + n, text },
    }] })
    const signature = createHmac('sha256', secrets.LINE_CHANNEL_SECRET).update(body).digest('base64')
    const response = await fetch(new URL('/v1/hooks/line', worker.url), {
      method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Line-Signature': signature },
    })
    assert.equal(response.status, 200)
  }
  await say('取回回答', { type: 'user', userId: owner })
  assert.deepEqual(replies.map((r) => r.messages[0].text), ['目前沒有待取回的回答。'])
  await say('取回回答', { type: 'group', groupId: group, userId: owner })
  await say('/allow-group', { type: 'group', groupId: group, userId: owner })
  await say('取回回答', { type: 'group', groupId: group, userId: owner })
  assert.equal(replies.length, 2) // only the /allow-group confirmation was added
  assert.equal((await worker.storedEvents()).length, 0)
})
