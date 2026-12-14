import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { routeEvents, stripSelfMentions } from '../src/line/inbound.ts'
import { groupRateLimit, groupRelay } from '../src/line/groups.ts'
import { LineState, type Sql } from '../src/line/state.ts'
import { startConfiguredWorker } from './worker.ts'

test('stripSelfMentions keeps only messages that mention the bot and removes the mention', () => {
  const self = (index: number, length: number) => ({ index, length, type: 'user', isSelf: true })
  assert.equal(stripSelfMentions({ id: '1', type: 'text', text: 'hi' }), null)
  assert.equal(stripSelfMentions({ id: '1', type: 'text', text: '@All hi', mention: { mentionees: [{ index: 0, length: 4, type: 'all' }] } }), null)
  assert.equal(stripSelfMentions({ id: '1', type: 'text', text: '@Bob hi', mention: { mentionees: [{ index: 0, length: 4, type: 'user', isSelf: false }] } }), null)
  assert.equal(stripSelfMentions({ id: '1', type: 'text', text: '@Muse 明天天氣？', mention: { mentionees: [self(0, 5)] } }), '明天天氣？')
  assert.equal(stripSelfMentions({ id: '1', type: 'text', text: '問 @Muse 一下 @Muse', mention: { mentionees: [self(2, 5), self(11, 5)] } }), '問 一下')
  assert.equal(groupRelay('家人', '小明', '你好'), '[LINE 群組「家人」] 小明：你好')
})

const owner = 'U' + 'a'.repeat(32)
const friend = 'U' + 'b'.repeat(32)
const group = 'C' + 'c'.repeat(32)
const other = 'C' + 'd'.repeat(32)
const secrets = { LINE_CHANNEL_ACCESS_TOKEN: 'line-access-token', LINE_OWNER_USER_ID: owner, LINE_CHANNEL_SECRET: 'line-channel-key' }

test('groups need the allowlist and an @mention; the speaker name is attached', async (t) => {
  const calls: string[] = []
  const outbound = async (request: Request) => {
    const url = new URL(request.url)
    calls.push(url.pathname)
    if (url.pathname.endsWith('/summary')) return Response.json({ groupName: '家人' })
    if (url.pathname === `/v2/bot/group/${group}/member/${friend}`) return Response.json({ displayName: '小明' })
    if (url.pathname.includes('/member/')) return new Response('not found', { status: 404 })
    return Response.json({})
  }
  const worker = await startConfiguredWorker(outbound as any, secrets)
  t.after(() => worker.close())

  let n = 0
  async function post(events: object[]) {
    const body = JSON.stringify({ events })
    const signature = createHmac('sha256', secrets.LINE_CHANNEL_SECRET).update(body).digest('base64')
    const response = await fetch(new URL('/v1/hooks/line', worker.url), {
      method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Line-Signature': signature },
    })
    assert.equal(response.status, 200)
  }
  const msg = (groupId: string, userId: string, text: string, mention = true, type = 'text') => ({
    type: 'message', webhookEventId: 'E' + ++n, replyToken: 'rt' + n,
    source: { type: 'group', groupId, userId },
    message: type === 'text'
      ? { type, id: 'm' + n, text, ...(mention ? { mention: { mentionees: [{ index: 0, length: 5, type: 'user', isSelf: true }] } } : {}) }
      : { type, id: 'm' + n },
  })

  // Not allowed yet: an @mention is ignored.
  await post([msg(group, friend, '@Muse 嗨')])
  assert.equal((await worker.storedEvents()).length, 0)

  await post([msg(group, owner, '/allow-group', false)])
  await post([
    msg(group, friend, '沒有提及', false),
    msg(group, friend, '', true, 'image'),
    msg(other, friend, '@Muse 別的群組'),
    msg(group, friend, '@Muse 明天天氣？'),
    msg(group, 'U' + 'e'.repeat(32), '@Muse 我沒同意個資'),
  ])
  const rows = await worker.storedEvents()
  // The question is the last line; earlier group text arrives as context above it (spec 7.4).
  assert.deepEqual(rows.map((r) => (JSON.parse(r.text).relay as string).split('\n').at(-1)), [
    '[LINE 群組「家人」] 小明：明天天氣？',
    '[LINE 群組「家人」] 群組成員：我沒同意個資',
  ])
  const envelope = JSON.parse(rows[0].text)
  assert.equal(envelope.lineId, group)
  assert.equal(envelope.lineType, 'group')
  // Images in groups never touch the Content API, and groups get no loading animation.
  assert.ok(!calls.some((p) => p.includes('/content') || p.includes('/loading')))
})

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

test('group rate limit: per member and per group within a sliding window', () => {
  const state = new LineState(memorySql())
  const limits = { windowMs: 60_000, perGroup: 4, perMember: 2 }
  const a = 'U' + '1'.repeat(32)
  const b = 'U' + '2'.repeat(32)
  const c = 'U' + '3'.repeat(32)
  assert.equal(state.admitGroupHit(group, a, 0, limits), true)
  assert.equal(state.admitGroupHit(group, a, 1, limits), true)
  assert.equal(state.admitGroupHit(group, a, 2, limits), false, 'member limit')
  assert.equal(state.admitGroupHit(group, b, 3, limits), true)
  assert.equal(state.admitGroupHit(group, b, 4, limits), true)
  assert.equal(state.admitGroupHit(group, c, 5, limits), false, 'group limit')
  assert.equal(state.admitGroupHit(other, c, 6, limits), true, 'other groups are independent')
  // Rejected hits are not recorded, so the window frees up after the earliest hits age out.
  assert.equal(state.admitGroupHit(group, c, 60_001, limits), true)
  assert.equal(state.admitGroupHit(group, a, 60_002, limits), true)
})

test('forgetGroup removes the allowlist entry, binding, pending answers, queued pushes and hits', () => {
  const state = new LineState(memorySql())
  state.allowGroup(group, '家人', owner, 1)
  state.setBinding(group, 'group', 's-2', 'work')
  state.startPending('E1', group, 1)
  state.queuePush(group, [{ type: 'text', text: 'later' }], 1)
  state.queuePush(owner, [{ type: 'text', text: 'mine' }], 1)
  state.admitGroupHit(group, friend, 1, { windowMs: 60_000, perGroup: 1, perMember: 1 })
  assert.equal(state.forgetGroup(group), true)
  assert.equal(state.groupLabel(group), null)
  assert.equal(state.bindingFor(group), null)
  assert.deepEqual(state.pendingFor(group), [])
  assert.deepEqual(state.queuedPushes().map((q) => q.lineId), [owner])
  assert.equal(state.admitGroupHit(group, friend, 2, { windowMs: 60_000, perGroup: 1, perMember: 1 }), true)
  assert.equal(state.forgetGroup(group), false)
})

test('leave events are routed for cleanup; other event types are not', () => {
  const routed = routeEvents({ LINE_OWNER_USER_ID: owner }, [
    { type: 'leave', webhookEventId: 'L1', source: { type: 'group', groupId: group } },
    { type: 'leave', webhookEventId: 'L2', source: { type: 'room', roomId: 'R' + 'f'.repeat(32) } },
    { type: 'join', webhookEventId: 'J1', source: { type: 'group', groupId: other } },
  ], 1)
  assert.deepEqual(routed.leftGroups, [group])
  assert.equal(routed.relayed.length + routed.groupCandidates.length + routed.commands.length, 0)
})

test('in an allowed group, members are rate-limited, the owner is not, and leaving forgets the group', async (t) => {
  const worker = await startConfiguredWorker((async (request: Request) => {
    const url = new URL(request.url)
    if (url.pathname.endsWith('/summary')) return Response.json({ groupName: '家人' })
    if (url.pathname.includes('/member/')) return Response.json({ displayName: '成員' })
    return Response.json({})
  }) as any, secrets)
  t.after(() => worker.close())
  let n = 100
  async function post(events: object[]) {
    const body = JSON.stringify({ events })
    const signature = createHmac('sha256', secrets.LINE_CHANNEL_SECRET).update(body).digest('base64')
    const response = await fetch(new URL('/v1/hooks/line', worker.url), {
      method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Line-Signature': signature },
    })
    assert.equal(response.status, 200)
  }
  const ask = (userId: string, text: string) => ({
    type: 'message', webhookEventId: 'E' + ++n, replyToken: 'rt' + n,
    source: { type: 'group', groupId: group, userId },
    message: { type: 'text', id: 'm' + n, text: '@Muse ' + text, mention: { mentionees: [{ index: 0, length: 5, type: 'user', isSelf: true }] } },
  })
  await post([ask(owner, '/allow-group')].map((e) => ({ ...e, message: { type: 'text', id: 'mx', text: '/allow-group' } })))
  await post([1, 2, 3, 4].map((i) => ask(friend, `q${i}`)))
  await post([1, 2, 3, 4].map((i) => ask(owner, `o${i}`)))
  const relays = (await worker.storedEvents()).map((r) => (JSON.parse(r.text).relay as string).split('\n').at(-1)!)
  assert.equal(relays.filter((r) => r.includes('q')).length, groupRateLimit.perMember)
  assert.equal(relays.filter((r) => r.includes('：o')).length, 4)

  await post([{ type: 'leave', webhookEventId: 'L9', source: { type: 'group', groupId: group } }])
  await post([ask(owner, 'after leave')])
  const after = (await worker.storedEvents()).map((r) => (JSON.parse(r.text).relay as string).split('\n').at(-1)!)
  assert.ok(!after.some((r) => r.includes('after leave')))
})
