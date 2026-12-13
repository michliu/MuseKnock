import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { stripSelfMentions } from '../src/line/inbound.ts'
import { groupRelay } from '../src/line/groups.ts'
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
  assert.deepEqual(rows.map((r) => JSON.parse(r.text).relay), [
    '[LINE 群組「家人」] 小明：明天天氣？',
    '[LINE 群組「家人」] 群組成員：我沒同意個資',
  ])
  const envelope = JSON.parse(rows[0].text)
  assert.equal(envelope.lineId, group)
  assert.equal(envelope.lineType, 'group')
  // Images in groups never touch the Content API, and groups get no loading animation.
  assert.ok(!calls.some((p) => p.includes('/content') || p.includes('/loading')))
})
