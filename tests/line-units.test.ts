import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyTag, splitText, textLimit } from '../src/line/send.ts'
import { taipeiMonth } from '../src/line/state.ts'
import { TurnTracker } from '../src/line/turn.ts'

test('splitText keeps short text whole and splits long text at paragraph boundaries', () => {
  assert.deepEqual(splitText('你好'), ['你好'])
  const para = 'a'.repeat(2000)
  const chunks = splitText(`${para}\n\n${para}\n\n${para}`)
  // Two paragraphs fit in one 4,980-unit chunk; the cut lands on the paragraph break.
  assert.deepEqual(chunks, [`${para}\n\n${para}`, para])
  for (const chunk of chunks) assert.ok(chunk.length <= textLimit - 20)
})

test('splitText caps at five messages and marks truncation', () => {
  const chunks = splitText('x'.repeat(40_000))
  assert.equal(chunks.length, 5)
  assert.match(chunks[4], /（內容過長，未送完）$/)
  for (const chunk of chunks) assert.ok(chunk.length + '\n\n[Push 180/180]'.length <= textLimit)
})

test('splitText never splits a URL or a surrogate pair', () => {
  const url = 'https://example.com/' + 'p'.repeat(60)
  const text = 'y'.repeat(4950) + ' ' + url
  const [first, second] = splitText(text)
  assert.ok(!first.includes('https://'))
  assert.equal(second, url)
  const emoji = '🌱'.repeat(3000)
  for (const chunk of splitText(emoji)) assert.doesNotMatch(chunk, /^[\udc00-\udfff]|[\ud800-\udbff]$/)
})

test('applyTag appends to the last text or adds a tag message', () => {
  assert.deepEqual(applyTag([{ type: 'text', text: 'hi' }], '[Reply]'), [{ type: 'text', text: 'hi\n\n[Reply]' }])
  assert.deepEqual(applyTag([{ type: 'location' }], '[Reply]'), [{ type: 'location' }, { type: 'text', text: '[Reply]' }])
  const five = [{ type: 'text', text: 'a' }, ...Array.from({ length: 4 }, () => ({ type: 'flex' }))]
  assert.equal(applyTag(five, '[Reply]')[0].text, 'a\n\n[Reply]')
})

test('taipeiMonth rolls over at Taipei midnight', () => {
  assert.equal(taipeiMonth(Date.UTC(2026, 11, 31, 15, 59)), '2026-12')
  assert.equal(taipeiMonth(Date.UTC(2026, 11, 31, 16, 0)), '2027-01')
})

const ev = (event: string, payload: object) => JSON.stringify({ type: 'event', event, payload })

test('TurnTracker ignores the subscription snapshot and assembles the answer', () => {
  const turn = new TurnTracker()
  // Snapshot of old state arrives before the acknowledgement.
  turn.push(ev('task.status', { status: 'completed' }), 100)
  turn.push(ev('delta.text_append', { message_id: 'assistant-msg-old', text: 'stale' }), 101)
  turn.push(ev('message.user', { message_id: 'u1', display_text: 'hi' }), 300)
  turn.acknowledge('u1', 310)
  assert.equal(turn.complete(5_000), false)
  turn.push(ev('task.status', { status: 'running' }), 400)
  turn.push(ev('delta.message_start', { message_id: 'assistant-msg-a' }), 1_800)
  turn.push(ev('delta.text_append', { message_id: 'assistant-msg-a', text: '1+1 等於 2' }), 1_801)
  turn.push(ev('delta.text_append', { message_id: 'assistant-msg-a', text: '。' }), 1_802)
  assert.equal(turn.complete(10_000), false)
  turn.push(ev('delta.message_done', { message_id: 'assistant-msg-a' }), 2_400)
  turn.push(ev('task.status', { status: 'completed' }), 2_450)
  assert.equal(turn.complete(3_000), false)
  assert.equal(turn.complete(5_500), true)
  assert.equal(turn.answer(), '1+1 等於 2。')
})

test('TurnTracker waits longer while a task is still running', () => {
  const turn = new TurnTracker()
  turn.acknowledge('u1', 0)
  turn.push(ev('message.user', { message_id: 'u1' }), 10)
  turn.push(ev('task.status', { status: 'running' }), 20)
  turn.push(ev('delta.message_done', { message_id: 'assistant-msg-a', display_text: '我查一下' }), 30)
  assert.equal(turn.complete(5_000), false)
  turn.push(ev('delta.message_done', { message_id: 'assistant-msg-b', display_text: '查好了' }), 20_000)
  turn.push(ev('task.status', { status: 'completed' }), 20_010)
  assert.equal(turn.complete(23_100), true)
  assert.equal(turn.answer(), '我查一下\n\n查好了')
})

test('TurnTracker strips control characters and completes an empty terminal turn', () => {
  const turn = new TurnTracker()
  turn.acknowledge('u1', 0)
  turn.push(ev('message.user', { message_id: 'u1' }), 1)
  turn.push(ev('task.status', { status: 'failed' }), 2)
  assert.equal(turn.complete(1_100), true)
  assert.equal(turn.answer(), '')
  const other = new TurnTracker()
  other.acknowledge('u1', 0)
  other.push(ev('message.user', { message_id: 'u1' }), 1)
  other.push(ev('delta.message_done', { message_id: 'assistant-msg-a', display_text: 'ok\x1b[31m' }), 2)
  assert.equal(other.answer(), 'ok[31m')
})

test('LINE_REPLY_WINDOW_MS can only shrink the Reply window', async () => {
  const { replyWindow } = await import('../src/line/send.ts')
  assert.equal(replyWindow({}), 50_000)
  assert.equal(replyWindow({ LINE_REPLY_WINDOW_MS: '1000' }), 1_000)
  for (const value of ['999', '60000', 'abc', '1.5']) assert.equal(replyWindow({ LINE_REPLY_WINDOW_MS: value }), 50_000)
})
