import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Response } from 'miniflare'
import {
  classifyFile, contentDisposition, decodeFileName, fileKey, filesListText, formatSize, formatTime, safeFileName, type FileEntry,
} from '../src/line/files.ts'
import { LineState, type Sql } from '../src/line/state.ts'
import { connect } from './mcp-client.ts'
import { sampleDocx } from './zip.ts'
import { startConfiguredWorker, waitForAssertion } from './worker.ts'

const owner = 'U' + 'a'.repeat(32)
const friend = 'U' + 'b'.repeat(32)
const group = 'C' + 'c'.repeat(32)
const other = 'C' + 'd'.repeat(32)
const secrets = { LINE_CHANNEL_ACCESS_TOKEN: 'line-access-token', LINE_OWNER_USER_ID: owner, LINE_CHANNEL_SECRET: 'line-channel-key' }
// 2026-12-31 16:30 UTC is 2027-01-01 00:30 in Taipei.
const newYear = Date.UTC(2026, 11, 31, 16, 30)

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

test('document types are kept; others, oversize files and missing storage are recorded only', () => {
  assert.deepEqual(classifyFile('報告.PPTX', 10, true), { save: true })
  for (const name of ['a.pdf', 'a.ppt', 'a.xls', 'a.xlsx', 'a.doc', 'a.docx', 'a.csv']) assert.equal(classifyFile(name, 1, true).save, true)
  assert.deepEqual(classifyFile('photos.zip', 10, true), { save: false, reason: '類型不在保存範圍' })
  assert.deepEqual(classifyFile('noext', 10, true), { save: false, reason: '類型不在保存範圍' })
  assert.deepEqual(classifyFile('big.pdf', 100 * 1024 * 1024 + 1, true), { save: false, reason: '超過 100 MB' })
  assert.deepEqual(classifyFile('a.pdf', 1, false), { save: false, reason: '未設定儲存空間' })
})

test('keys, times and sizes use Taipei time and safe names', () => {
  assert.equal(fileKey(group, '123', '../季報 v2?.pptx', newYear), `groups/${group}/2027-01/123-.._季報 v2_.pptx`)
  assert.equal(safeFileName('///'), '_')
  assert.equal(formatTime(newYear), '2027-01-01 00:30')
  assert.equal(formatSize(512), '512 B')
  assert.equal(formatSize(2048), '2.0 KB')
  assert.equal(formatSize(2.3 * 1024 * 1024), '2.3 MB')
  assert.equal(contentDisposition('季報 "Q4".pptx'),
    `attachment; filename="__ _Q4_.pptx"; filename*=UTF-8''${encodeURIComponent('季報 "Q4".pptx')}`)
})

test('the /files text lists newest first with links or status', () => {
  const entry = (id: number, status: FileEntry['status'], reason: string | null = null): FileEntry => ({
    id, groupId: group, label: '家人', uploader: '小明', fileName: `f${id}.pdf`, fileSize: 2048, receivedAt: newYear, status, reason,
  })
  const text = filesListText([entry(2, 'saved'), entry(1, 'skipped', '類型不在保存範圍')], new Map([[2, 'https://w/v1/files/t']]), null, '')
  assert.match(text, /^所有群組的檔案/)
  assert.match(text, /#2 f2\.pdf（2\.0 KB）\n家人｜小明｜2027-01-01 00:30\nhttps:\/\/w\/v1\/files\/t/)
  assert.match(text, /#1 f1\.pdf（2\.0 KB）\n家人｜小明｜2027-01-01 00:30\n未保存：類型不在保存範圍/)
  assert.equal(filesListText([], new Map(), '家人', '報告'), '「家人」中含「報告」的檔案：沒有紀錄。')
})

test('file records: dedupe by message, filter by group and name (LIKE-safe), links expire, delete', () => {
  const state = new LineState(memorySql())
  state.allowGroup(group, '家人', owner, 0)
  const add = (groupId: string, messageId: string, fileName: string) => state.addFile({
    groupId, groupLabel: groupId === group ? '家人' : '舊群組', messageId, userId: friend, uploader: '小明', fileName, fileSize: 1, receivedAt: 1, status: 'pending', reason: null, key: 'k' + messageId,
  })
  const a = add(group, 'm1', '100%_report.pdf')!
  assert.equal(add(group, 'm1', 'again.pdf'), null)
  add(group, 'm2', '1000_report.pdf')
  add(other, 'm3', 'other.pdf')
  assert.deepEqual(state.listFiles({ limit: 10 }).map((e) => [e.fileName, e.label]),
    [['other.pdf', '舊群組'], ['1000_report.pdf', '家人'], ['100%_report.pdf', '家人']])
  // The label kept at upload time remains after the group is disallowed; a renamed group shows its current label.
  state.disallowGroup(group)
  assert.equal(state.listFiles({ groupId: group, limit: 1 })[0].label, '家人')
  state.allowGroup(group, '家族', owner, 0)
  assert.equal(state.listFiles({ groupId: group, limit: 1 })[0].label, '家族')
  assert.deepEqual(state.listFiles({ groupId: group, query: '100%_', limit: 10 }).map((e) => e.fileName), ['100%_report.pdf'])
  assert.deepEqual(state.pendingFileIds().length, 3)

  state.setFileStatus(a, 'saved', null, 'application/pdf')
  state.addFileLink('h1', a, 100)
  assert.deepEqual({ ...state.fileByLink('h1', 99) }, { r2_key: 'km1', file_name: '100%_report.pdf', content_type: 'application/pdf' })
  assert.equal(state.fileByLink('h1', 100), null)
  state.addFileLink('h2', a, 1000)
  assert.deepEqual(state.deleteFile(a), { key: 'km1' })
  assert.equal(state.fileByLink('h2', 1), null)
  assert.equal(state.deleteFile(a), undefined)
})

test('an existing line_files table gains group_label, filled from the allowlist', () => {
  const sql = memorySql()
  sql.exec(`CREATE TABLE line_allowed_groups (group_id TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE COLLATE NOCASE,
    allowed_by TEXT NOT NULL, allowed_at INTEGER NOT NULL);
    CREATE TABLE line_files (id INTEGER PRIMARY KEY AUTOINCREMENT, group_id TEXT NOT NULL, message_id TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL, uploader TEXT NOT NULL, file_name TEXT NOT NULL, file_size INTEGER NOT NULL, content_type TEXT,
    received_at INTEGER NOT NULL, status TEXT NOT NULL, reason TEXT, attempts INTEGER NOT NULL DEFAULT 0, r2_key TEXT)`)
  sql.exec("INSERT INTO line_allowed_groups VALUES (?, '測試', ?, 0)", group, owner)
  sql.exec("INSERT INTO line_files (group_id, message_id, user_id, uploader, file_name, file_size, received_at, status) VALUES (?, 'm', ?, '小明', 'a.docx', 1, 0, 'saved')", group, friend)
  const state = new LineState(sql)
  state.disallowGroup(group)
  assert.equal(state.listFiles({ limit: 1 })[0].label, '測試')
})

test('URL-encoded file names are decoded on receipt and in existing records', () => {
  assert.equal(decodeFileName('645_2027_Q1_%E9%96%8B%E6%A8%93.pdf'), '645_2027_Q1_開樓.pdf')
  assert.equal(decodeFileName('季報 100%.docx'), '季報 100%.docx')
  assert.equal(decodeFileName('bad%E9.docx'), 'bad%E9.docx')
  assert.equal(decodeFileName('plain.docx'), 'plain.docx')
  const sql = memorySql()
  const line = new LineState(sql)
  line.addFile({
    groupId: group, groupLabel: '家人', messageId: 'f9', userId: friend, uploader: '小明', fileName: '%E7%8E%8B.docx', fileSize: 1,
    receivedAt: newYear, status: 'saved', reason: null, key: 'k',
  })
  const reopened = new LineState(sql)
  assert.equal(reopened.listFiles({ limit: 5 })[0].fileName, '王.docx')
})

test('unsend forgets context and retracts files; edits update context', () => {
  const line = new LineState(memorySql())
  line.allowGroup(group, owner, '家人', newYear)
  line.addContext({ groupId: group, userId: friend, messageId: 'm1', text: '原文', at: newYear })
  line.addContext({ groupId: group, userId: friend, messageId: 'm2', text: '保留', at: newYear })
  const file = line.addFile({
    groupId: group, groupLabel: '家人', messageId: 'f1', userId: friend, uploader: '小明', fileName: 'a.docx', fileSize: 1,
    receivedAt: newYear, status: 'saved', reason: null, key: 'groups/k1',
  })!
  line.addFileLink('h1', file, newYear + 60_000)
  line.editContext('m2', '已編輯')
  assert.deepEqual(line.retract(['m1', 'f1', 'unknown']), ['groups/k1'])
  assert.deepEqual(line.retract(['f1']), [])
  assert.deepEqual(line.contextBefore(group, 'next', newYear).map((c) => c.text), ['已編輯'])
  const entry = line.fileEntry(file)!
  assert.equal(entry.status, 'retracted')
  assert.equal(entry.reason, '上傳者已收回')
  assert.equal(line.savedFileKey(file), null)
  assert.equal(line.fileByLink('h1', newYear), null)
})

test('group files: allowed groups only, documents saved to R2, noted, listed with links, deletable', async (t) => {
  const pptx = new TextEncoder().encode('PK fake pptx bytes')
  const docx = sampleDocx()
  const replies: any[] = []
  const worker = await startConfiguredWorker((async (request: Request) => {
    const url = new URL(request.url)
    if (url.pathname.endsWith('/summary')) return Response.json({ groupName: '家人' })
    if (url.pathname.includes('/member/')) return Response.json({ displayName: '小明' })
    if (url.hostname === 'api-data.line.me' && url.pathname === '/v2/bot/message/f1/content') {
      return new Response(pptx, { headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
        'Content-Length': String(pptx.length),
      } })
    }
    if (url.hostname === 'api-data.line.me' && url.pathname === '/v2/bot/message/f3/content') {
      return new Response(docx, { headers: { 'Content-Length': String(docx.length) } })
    }
    if (url.pathname === '/v2/bot/message/reply') { replies.push(await request.json()); return Response.json({}) }
    return Response.json({})
  }) as any, secrets)
  t.after(() => worker.close())
  const admin = await connect(new URL('/mcp', worker.url), 'MCP_ADMIN_TOKEN-test')
  t.after(() => admin.close())

  let n = 0
  async function post(groupId: string, userId: string, message: object) {
    const body = JSON.stringify({ events: [{
      type: 'message', webhookEventId: 'E' + ++n, replyToken: 'rt' + n, source: { type: 'group', groupId, userId }, message,
    }] })
    const signature = createHmac('sha256', secrets.LINE_CHANNEL_SECRET).update(body).digest('base64')
    const response = await fetch(new URL('/v1/hooks/line', worker.url), {
      method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Line-Signature': signature },
    })
    assert.equal(response.status, 200)
  }
  const file = (id: string, fileName: string, fileSize: number) => ({ type: 'file', id, fileName, fileSize })
  const notes = async () => (await worker.storedEvents()).map((r) => JSON.parse(r.text)).filter((e) => e.note)

  await post(other, friend, file('f0', 'secret.pdf', 10))
  await post(group, owner, { type: 'text', id: 't1', text: '/allow-group' })
  await post(group, friend, file('f1', '季報.pptx', pptx.length))
  await post(group, friend, file('f2', 'photos.zip', 99))
  await post(group, friend, file('f1', '季報.pptx', pptx.length))

  await waitForAssertion(async () => {
    const relays = (await notes()).map((e) => e.relay as string)
    assert.equal(relays.length, 2)
    assert.match(relays[0], /^\[MuseKnock\] LINE 群組「家人」：小明 於 \d{4}-\d\d-\d\d \d\d:\d\d 上傳 #\d+「季報\.pptx」（18 B），已保存。/)
    assert.match(relays[1], /上傳 #\d+「photos\.zip」（99 B），未保存：類型不在保存範圍。/)
  })

  await post(group, owner, { type: 'text', id: 't2', text: '/files' })
  const listed = replies.at(-1).messages[0].text as string
  assert.match(listed, /^「家人」的檔案/)
  assert.ok(!listed.includes('secret.pdf'))
  const link = /(http:\/\/[^\s]+\/v1\/files\/[A-Za-z0-9_-]+)/.exec(listed)![1]
  const download = await fetch(link)
  assert.equal(download.status, 200)
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), pptx)
  assert.match(download.headers.get('Content-Disposition')!, /filename\*=UTF-8''%E5%AD%A3%E5%A0%B1\.pptx/)

  const tool = await admin.callTool({ name: 'list_line_files', arguments: { group: '家人', query: '季報' } })
  const files = (tool.structuredContent as any).files
  assert.equal(files.length, 1)
  assert.equal(files[0].uploader, '小明')
  assert.match(files[0].downloadUrl, /\/v1\/files\//)
  assert.ok(!JSON.stringify(tool.structuredContent).includes(group))
  assert.equal((await admin.callTool({ name: 'list_line_files', arguments: { group: '沒有' } })).isError, true)

  await post(group, friend, file('f3', '會議.docx', docx.length))
  await waitForAssertion(async () => assert.equal((await notes()).length, 3))
  const docxId = (await admin.callTool({ name: 'list_line_files', arguments: { query: '會議' } }) as any).structuredContent.files[0].id
  const read = await admin.callTool({ name: 'read_line_file', arguments: { id: docxId } })
  assert.equal((read.structuredContent as any).text, '季報 & 摘要\n營收 \t成長12%\n下一行\n項目\t金額\n營收\t1200')
  assert.equal((read.structuredContent as any).group, '家人')
  assert.equal((read.structuredContent as any).nextOffset, null)
  const pptxRead = await admin.callTool({ name: 'read_line_file', arguments: { id: files[0].id } })
  assert.equal(pptxRead.isError, true)
  assert.equal((await admin.callTool({ name: 'read_line_file', arguments: { id: 9999 } })).isError, true)

  const id = /#(\d+) 季報\.pptx/.exec(listed)![1]
  await post(group, owner, { type: 'text', id: 't3', text: `/delfile ${id}` })
  assert.equal(replies.at(-1).messages[0].text, `已刪除 #${id}。`)
  assert.equal((await fetch(link)).status, 404)
  assert.equal((await fetch(new URL('/v1/files/not-a-real-token-at-all', worker.url))).status, 404)

  await post(group, owner, { type: 'text', id: 't4', text: '/files 會議' })
  const docxLink = /(http:\/\/[^\s]+\/v1\/files\/[A-Za-z0-9_-]+)/.exec(replies.at(-1).messages[0].text)![1]
  assert.equal((await fetch(docxLink)).status, 200)
  const body = JSON.stringify({ events: [{ type: 'unsend', webhookEventId: 'U1', source: { type: 'group', groupId: group, userId: friend }, unsend: { messageId: 'f3' } }] })
  const signature = createHmac('sha256', secrets.LINE_CHANNEL_SECRET).update(body).digest('base64')
  assert.equal((await fetch(new URL('/v1/hooks/line', worker.url), {
    method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-Line-Signature': signature },
  })).status, 200)
  assert.equal((await fetch(docxLink)).status, 404)
  const after = (await admin.callTool({ name: 'list_line_files', arguments: { query: '會議' } }) as any).structuredContent.files[0]
  assert.equal(after.status, 'retracted')
  assert.equal(after.downloadUrl, undefined)
  assert.equal((await admin.callTool({ name: 'read_line_file', arguments: { id: docxId } })).isError, true)
})
