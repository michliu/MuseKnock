import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { connect } from './mcp-client.ts'
import { startConfiguredWorker } from './worker.ts'

const owner = 'U' + 'a'.repeat(32)
const stranger = 'U' + 'b'.repeat(32)
const secrets = {
  LINE_CHANNEL_ACCESS_TOKEN: 'line-access-token',
  LINE_OWNER_USER_ID: owner,
  LINE_CHANNEL_SECRET: 'line-channel-key',
}

function lineMock(usage = 7) {
  const requests: { url: string; auth: string | null; retryKey: string | null; body: any }[] = []
  const outbound = async (request: Request) => {
    const url = new URL(request.url)
    if (url.hostname !== 'api.line.me') return new Response(null, { status: 503 })
    requests.push({
      url: url.pathname,
      auth: request.headers.get('Authorization'),
      retryKey: request.headers.get('X-Line-Retry-Key'),
      body: request.method === 'POST' ? await request.json() : null,
    })
    if (url.pathname === '/v2/bot/message/quota/consumption') return Response.json({ totalUsage: usage })
    return Response.json({})
  }
  return { requests, outbound }
}

test('send_line_message pushes to the owner by default, tags the count and rejects others', async (t) => {
  const mock = lineMock(7)
  const worker = await startConfiguredWorker(mock.outbound as any, secrets)
  t.after(() => worker.close())
  const url = new URL('/mcp', worker.url)
  const admin = await connect(url, 'MCP_ADMIN_TOKEN-test')
  const reader = await connect(url, 'MCP_TOKEN-test')
  t.after(() => Promise.all([admin.close(), reader.close()]))

  for (const to of [undefined, 'me', 'ME', owner]) {
    const sent = await admin.callTool({
      name: 'send_line_message',
      arguments: { ...(to ? { to } : {}), text: '晚安', quickReply: [{ label: '好', text: '好' }] },
    })
    assert.equal(sent.isError, undefined)
  }
  const pushes = mock.requests.filter((r) => r.url === '/v2/bot/message/push')
  assert.equal(pushes.length, 4)
  assert.equal(pushes[0].auth, 'Bearer line-access-token')
  assert.match(pushes[0].retryKey ?? '', /^[0-9a-f-]{36}$/)
  assert.deepEqual(pushes[0].body, {
    to: owner,
    messages: [{
      type: 'text', text: '晚安\n\n[Push 8/180]',
      quickReply: { items: [{ type: 'action', action: { type: 'message', label: '好', text: '好' } }] },
    }],
  })
  // The local counter wins once it is ahead of LINE's reported usage.
  assert.equal(pushes[3].body.messages[0].text, '晚安\n\n[Push 11/180]')

  for (const to of [stranger, 'C' + 'c'.repeat(32), '家人']) {
    const rejected = await admin.callTool({ name: 'send_line_message', arguments: { to, text: 'x' } })
    assert.equal(rejected.isError, true)
  }
  assert.equal(mock.requests.filter((r) => r.url === '/v2/bot/message/push').length, 4)

  assert.equal((await reader.listTools()).tools.some((tool) => tool.name === 'send_line_message'), false)
  assert.deepEqual((await reader.callTool({ name: 'list_line_targets' })).structuredContent, {
    targets: [{ to: 'me', type: 'user' }],
  })
})

test('send_line_message queues for next month once the Push cap is reached', async (t) => {
  const mock = lineMock(180)
  const worker = await startConfiguredWorker(mock.outbound as any, secrets)
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())
  const queued = await admin.callTool({ name: 'send_line_message', arguments: { text: 'x' } })
  assert.equal(queued.isError, undefined)
  assert.equal((queued.structuredContent as any).route, 'queued_next_month')
  assert.equal(mock.requests.filter((r) => r.url === '/v2/bot/message/push').length, 0)
})

test('send_line_message reports missing configuration and LINE errors as tool errors', async (t) => {
  const missing = await startConfiguredWorker(undefined, { LINE_OWNER_USER_ID: owner })
  t.after(() => missing.close())
  const a = await connect(new URL('/mcp', missing.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => a.close())
  const notConfigured = await a.callTool({ name: 'send_line_message', arguments: { text: 'x' } })
  assert.equal(notConfigured.isError, true)
  assert.match(JSON.stringify(notConfigured.content), /LINE_CHANNEL_ACCESS_TOKEN/)

  const failing = await startConfiguredWorker(
    (async () => new Response('{"message":"bad"}', { status: 400 })) as any,
    secrets,
  )
  t.after(() => failing.close())
  const b = await connect(new URL('/mcp', failing.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => b.close())
  const rejected = await b.callTool({ name: 'send_line_message', arguments: { text: 'x' } })
  assert.equal(rejected.isError, true)
  assert.match(JSON.stringify(rejected.content), /HTTP 400/)
})

function lineHeaders(body: string) {
  return { 'X-Line-Signature': createHmac('sha256', secrets.LINE_CHANNEL_SECRET).update(body).digest('base64') }
}

test('two-way mode queues only the owner\'s 1:1 text, shows loading and keeps the reply token from Muse', async (t) => {
  const mock = lineMock()
  const worker = await startConfiguredWorker(mock.outbound as any, secrets)
  t.after(() => worker.close())
  const message = (id: string, source: object, msg: object = { type: 'text', id, text: '你好' }) => ({
    type: 'message', webhookEventId: id, replyToken: 'rt-' + id, source, message: msg,
  })
  const body = JSON.stringify({
    events: [
      message('E1', { type: 'user', userId: owner }),
      message('E2', { type: 'user', userId: stranger }),
      message('E3', { type: 'group', groupId: 'C' + 'c'.repeat(32), userId: owner }),
      message('E4', { type: 'user', userId: owner }, { type: 'sticker', id: 'E4' }),
      { type: 'follow', webhookEventId: 'E5', source: { type: 'user', userId: owner } },
    ],
  })
  const response = await fetch(new URL('/v1/hooks/line', worker.url), {
    method: 'POST', body, headers: { 'Content-Type': 'application/json', ...lineHeaders(body) },
  })
  assert.equal(response.status, 200)
  const rows = await worker.storedEvents()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].key, 'E1')
  const envelope = JSON.parse(rows[0].text)
  assert.equal(envelope.relay, '[LINE 1對1]\n你好')
  assert.equal(envelope.replyToken, 'rt-E1')
  assert.ok(!envelope.relay.includes('rt-E1'))
  const loading = mock.requests.filter((r) => r.url === '/v2/bot/chat/loading/start')
  assert.deepEqual(loading.map((r) => r.body), [{ chatId: owner, loadingSeconds: 60 }])
})

test('send_line_cards and send_line_location push Flex and Location with the tag message', async (t) => {
  const mock = lineMock(0)
  const worker = await startConfiguredWorker(mock.outbound as any, secrets)
  t.after(() => worker.close())
  const url = new URL('/mcp', worker.url)
  const admin = await connect(url, 'MCP_ADMIN_TOKEN-test')
  const reader = await connect(url, 'MCP_TOKEN-test')
  t.after(() => Promise.all([admin.close(), reader.close()]))

  const cards = await admin.callTool({ name: 'send_line_cards', arguments: {
    cards: [{ title: 'A', imageUrl: 'https://example.com/a.jpg', actions: [{ type: 'uri', label: '開', value: 'https://example.com' }] }],
    quickReply: [{ label: '好', text: '好' }],
  } })
  assert.equal(cards.isError, undefined)
  const location = await admin.callTool({ name: 'send_line_location', arguments: {
    title: '台北 101', address: '信義路五段 7 號', latitude: 25.0339, longitude: 121.5645,
  } })
  assert.equal(location.isError, undefined)
  const bad = await admin.callTool({ name: 'send_line_cards', arguments: { cards: [{ title: 'A', imageUrl: 'http://x', actions: [] }] } })
  assert.equal(bad.isError, true)
  const stranger = await admin.callTool({ name: 'send_line_location', arguments: {
    to: 'U' + 'f'.repeat(32), title: 't', address: 'a', latitude: 0, longitude: 0,
  } })
  assert.equal(stranger.isError, true)

  const pushes = mock.requests.filter((r) => r.url === '/v2/bot/message/push')
  assert.equal(pushes.length, 2)
  const [flex, tag] = pushes[0].body.messages
  assert.equal(flex.type, 'flex')
  assert.equal(flex.contents.hero.url, 'https://example.com/a.jpg')
  assert.equal(flex.quickReply, undefined)
  assert.equal(tag.text, '[Push 1/180]')
  assert.equal(tag.quickReply.items[0].action.text, '好')
  assert.deepEqual(pushes[1].body.messages, [
    { type: 'location', title: '台北 101', address: '信義路五段 7 號', latitude: 25.0339, longitude: 121.5645 },
    { type: 'text', text: '[Push 2/180]' },
  ])
  assert.equal((await reader.listTools()).tools.some((tool) => tool.name.startsWith('send_line_')), false)
})
