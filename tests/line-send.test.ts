import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { connect } from './mcp-client.ts'
import { startConfiguredWorker } from './worker.ts'

const owner = 'U' + 'a'.repeat(32)
const stranger = 'U' + 'b'.repeat(32)
const secrets = { LINE_CHANNEL_ACCESS_TOKEN: 'line-access-token', LINE_OWNER_USER_ID: owner }

function lineMock() {
  const requests: { url: string; auth: string | null; retryKey: string | null; body: any }[] = []
  const outbound = async (request: Request) => {
    const url = new URL(request.url)
    if (url.hostname !== 'api.line.me') return new Response(null, { status: 503 })
    requests.push({
      url: url.pathname,
      auth: request.headers.get('Authorization'),
      retryKey: request.headers.get('X-Line-Retry-Key'),
      body: await request.json(),
    })
    return Response.json({ sentMessages: [{ id: '1' }] })
  }
  return { requests, outbound }
}

test('send_line_message pushes text with quick replies to the owner only', async (t) => {
  const mock = lineMock()
  const worker = await startConfiguredWorker(mock.outbound as any, secrets)
  t.after(() => worker.close())
  const url = new URL('/mcp', worker.url)
  const admin = await connect(url, 'MCP_ADMIN_TOKEN-test')
  const reader = await connect(url, 'MCP_TOKEN-test')
  t.after(() => Promise.all([admin.close(), reader.close()]))

  const sent = await admin.callTool({
    name: 'send_line_message',
    arguments: { to: owner, text: '晚安', quickReply: [{ label: '好', text: '好' }] },
  })
  assert.equal(sent.isError, undefined)
  assert.deepEqual(sent.structuredContent, { route: 'push', messages: 1 })
  assert.equal(mock.requests.length, 1)
  const [push] = mock.requests
  assert.equal(push.url, '/v2/bot/message/push')
  assert.equal(push.auth, 'Bearer line-access-token')
  assert.match(push.retryKey ?? '', /^[0-9a-f-]{36}$/)
  assert.deepEqual(push.body, {
    to: owner,
    messages: [{
      type: 'text', text: '晚安',
      quickReply: { items: [{ type: 'action', action: { type: 'message', label: '好', text: '好' } }] },
    }],
  })

  for (const to of [stranger, 'C' + 'c'.repeat(32)]) {
    const rejected = await admin.callTool({ name: 'send_line_message', arguments: { to, text: 'x' } })
    assert.equal(rejected.isError, true)
  }
  assert.equal(mock.requests.length, 1)

  assert.equal((await reader.listTools()).tools.some((tool) => tool.name === 'send_line_message'), false)
})

test('send_line_message reports missing configuration and LINE errors without throwing', async (t) => {
  const worker = await startConfiguredWorker(
    (async () => new Response('{"message":"bad"}', { status: 400 })) as any,
    { LINE_OWNER_USER_ID: owner },
  )
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())
  const missing = await admin.callTool({ name: 'send_line_message', arguments: { to: owner, text: 'x' } })
  assert.equal(missing.isError, true)
  assert.match(JSON.stringify(missing.content), /LINE_CHANNEL_ACCESS_TOKEN/)
})

test('send_line_message surfaces a LINE rejection as a tool error', async (t) => {
  const worker = await startConfiguredWorker(
    (async () => new Response('{"message":"bad"}', { status: 400 })) as any,
    secrets,
  )
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())
  const rejected = await admin.callTool({ name: 'send_line_message', arguments: { to: owner, text: 'x' } })
  assert.equal(rejected.isError, true)
  assert.match(JSON.stringify(rejected.content), /HTTP 400/)
})
