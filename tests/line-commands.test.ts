import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { parseCommand, runCommand, type Command, type CommandOps } from '../src/line/commands.ts'
import { connect } from './mcp-client.ts'
import { startConfiguredWorker } from './worker.ts'

test('parseCommand recognises the five commands and flags unknown ones', () => {
  assert.deepEqual(parseCommand('/chat'), { name: 'chat', arg: '' })
  assert.deepEqual(parseCommand('  /CHAT  2 '), { name: 'chat', arg: '2' })
  assert.deepEqual(parseCommand('/allow-group 家人'), { name: 'allow-group', arg: '家人' })
  assert.deepEqual(parseCommand('/status'), { name: 'status', arg: '' })
  assert.deepEqual(parseCommand('/nope'), { name: 'unknown', arg: '' })
  assert.equal(parseCommand('hello /chat'), null)
  assert.equal(parseCommand('/'), null)
})

function fakeOps(overrides: Partial<CommandOps> = {}) {
  const calls: string[] = []
  const chats = [{ name: 'MuseKnock', sessionId: 's-1' }, { name: 'work', sessionId: 's-2' }]
  const ops: CommandOps = {
    listChats: () => chats,
    currentSessionId: () => 's-1',
    bind: (chatId, _type, chat) => { calls.push(`bind ${chatId} ${chat.name}`) },
    register: async (sessionId) => { calls.push(`register ${sessionId}`); return { name: 'chat-new', sessionId } },
    groupName: async () => '家人群組',
    allowGroup: (groupId, label) => { calls.push(`allow ${groupId} ${label}`); return 'ok' },
    disallowGroup: (groupId) => { calls.push(`disallow ${groupId}`); return true },
    files: async (c) => { calls.push(`files ${c.chatId} ${c.arg}`); return 'files list' },
    deleteFile: async (id) => { calls.push(`delfile ${id}`); return id === 7 },
    status: async (chatId) => {
      calls.push(`status ${chatId}`)
      return {
        pushUsed: 12, lineUsage: 14, cap: 180, sideChat: 'MuseKnock',
        pendingReady: 1, pendingWriting: 2, queuedPushes: 0, breaker: 'closed',
      }
    },
    ...overrides,
  }
  return { ops, calls }
}

const owner = 'U' + 'a'.repeat(32)
const group = 'C' + 'c'.repeat(32)
const cmd = (name: Command['name'], arg = '', chatType: Command['chatType'] = 'user'): Command =>
  ({ name, arg, chatType, chatId: chatType === 'user' ? owner : group })

test('/chat lists side chats with quick replies and switches by number, name or URL', async () => {
  const { ops, calls } = fakeOps()
  const [list] = await runCommand(cmd('chat'), ops)
  assert.match(list.text as string, /1\. MuseKnock（目前）\n2\. work/)
  assert.deepEqual((list.quickReply as any).items.map((i: any) => i.action.text), ['/chat MuseKnock', '/chat work'])
  await runCommand(cmd('chat', '2'), ops)
  await runCommand(cmd('chat', 'WORK'), ops)
  const id = '12345678-1234-1234-1234-123456789abc'
  await runCommand(cmd('chat', `https://muse.example/chat/${id}?x=1`), ops)
  assert.deepEqual(calls, [`bind ${owner} work`, `bind ${owner} work`, `register ${id}`, `bind ${owner} chat-new`])
  const [missing] = await runCommand(cmd('chat', '9'), ops)
  assert.match(missing.text as string, /找不到/)
})

test('/files and /delfile pass through to the file store; /delfile needs a number', async () => {
  const { ops, calls } = fakeOps()
  assert.equal((await runCommand(cmd('files', '報告'), ops))[0].text, 'files list')
  assert.equal((await runCommand(cmd('delfile', '#7'), ops))[0].text, '已刪除 #7。')
  assert.equal((await runCommand(cmd('delfile', '8'), ops))[0].text, '找不到 #8。')
  assert.match((await runCommand(cmd('delfile', 'abc'), ops))[0].text as string, /請用 \/delfile/)
  assert.deepEqual(calls, [`files ${owner} 報告`, 'delfile 7', 'delfile 8'])
})

test('/status reports push usage, side chat, pending answers, queue and breaker', async () => {
  const { ops, calls } = fakeOps()
  const [reply] = await runCommand(cmd('status'), ops)
  const text = reply.text as string
  assert.deepEqual(calls, [`status ${owner}`])
  assert.match(text, /本月 Push：12\/180（LINE 回報 14）/)
  assert.match(text, /side chat：MuseKnock/)
  assert.match(text, /1 篇可取回、2 篇還在寫/)
  assert.match(text, /排隊中的主動通知：0 則/)
  assert.match(text, /斷路器：正常/)

  const failed = fakeOps({
    status: async () => ({
      pushUsed: 0, lineUsage: null, cap: 180, sideChat: null,
      pendingReady: 0, pendingWriting: 0, queuedPushes: 3, breaker: 'open',
    }),
  })
  const [degraded] = await runCommand(cmd('status'), failed.ops)
  const d = degraded.text as string
  assert.match(d, /LINE 回報 查詢失敗/)
  assert.match(d, /side chat：未設定/)
  assert.match(d, /0 篇可取回\n/)
  assert.match(d, /已跳開/)
})

test('/allow-group uses the group name, validates labels and rejects 1:1 use', async () => {
  const { ops, calls } = fakeOps()
  assert.match((await runCommand(cmd('allow-group'), ops))[0].text as string, /請在群組中使用/)
  await runCommand(cmd('allow-group', '', 'group'), ops)
  await runCommand(cmd('allow-group', '家人', 'group'), ops)
  assert.deepEqual(calls, [`allow ${group} 家人群組`, `allow ${group} 家人`])
  assert.match((await runCommand(cmd('allow-group', 'me', 'group'), ops))[0].text as string, /不能是 me/)
  const taken = fakeOps({ allowGroup: () => 'label_taken' })
  assert.match((await runCommand(cmd('allow-group', 'x', 'group'), taken.ops))[0].text as string, /已被其他群組使用/)
})

const secrets = {
  LINE_CHANNEL_ACCESS_TOKEN: 'line-access-token',
  LINE_OWNER_USER_ID: owner,
  LINE_CHANNEL_SECRET: 'line-channel-key',
}

test('commands run in the Worker for the owner only, even in a group not yet allowed', async (t) => {
  const replies: any[] = []
  const pushes: any[] = []
  const outbound = async (request: Request) => {
    const url = new URL(request.url)
    if (url.pathname === '/v2/bot/message/reply') replies.push(await request.json())
    else if (url.pathname === '/v2/bot/message/push') pushes.push(await request.json())
    else if (url.pathname.endsWith('/summary')) return Response.json({ groupName: '家人' })
    else if (url.pathname.endsWith('/members/count')) return Response.json({ count: 3 })
    else if (url.pathname === '/v2/bot/message/quota/consumption') return Response.json({ totalUsage: 0 })
    return Response.json({})
  }
  const worker = await startConfiguredWorker(outbound as any, secrets)
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())

  let n = 0
  async function say(text: string, source: object) {
    const body = JSON.stringify({ events: [{
      type: 'message', webhookEventId: 'E' + ++n, replyToken: 'rt' + n, source,
      message: { type: 'text', id: 'm' + n, text },
    }] })
    const signature = createHmac('sha256', secrets.LINE_CHANNEL_SECRET).update(body).digest('base64')
    const response = await fetch(new URL('/v1/hooks/line', worker.url), {
      method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Line-Signature': signature },
    })
    assert.equal(response.status, 200)
  }
  const inGroup = (userId: string) => ({ type: 'group', groupId: group, userId })

  await say('/help', { type: 'user', userId: owner })
  assert.equal(replies.length, 1)
  assert.equal(replies[0].replyToken, 'rt1')
  assert.match(replies[0].messages[0].text, /指令一覽/)

  await say('/help', { type: 'user', userId: 'U' + 'b'.repeat(32) })
  await say('/allow-group', inGroup('U' + 'b'.repeat(32)))
  assert.equal(replies.length, 1)

  await say('/allow-group', inGroup(owner))
  assert.match(replies[1].messages[0].text, /標籤為「家人」/)
  assert.deepEqual((await admin.callTool({ name: 'list_line_targets' })).structuredContent, {
    targets: [{ to: 'me', type: 'user' }, { to: '家人', type: 'group' }],
  })
  assert.equal((await admin.callTool({ name: 'send_line_message', arguments: { to: '家人', text: '開飯' } })).isError, undefined)
  assert.equal(pushes.at(-1).to, group)
  assert.equal(pushes.at(-1).messages[0].text, '開飯\n\n[Push 3/180]')

  await say('/disallow-group', inGroup(owner))
  assert.match(replies[2].messages[0].text, /已取消/)
  assert.equal((await admin.callTool({ name: 'send_line_message', arguments: { to: '家人', text: 'x' } })).isError, true)

  await say('/chat', { type: 'user', userId: owner })
  assert.match(replies[3].messages[0].text, /1\. Notifications（目前）/)
  await say('/chat 1', { type: 'user', userId: owner })
  assert.match(replies[4].messages[0].text, /已切換/)

  // Commands never reach Muse.
  assert.equal((await worker.storedEvents()).length, 0)
})
