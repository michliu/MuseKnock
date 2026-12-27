import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dollAnswerTimeoutMs, dollAnswerView, dollMessage, parseDollEnvelope } from '../src/doll.ts'
import { startConfiguredWorker, startWorker } from './worker.ts'

const dollToken = 'DOLL_TOKEN-test'

test('doll envelope and message helpers', () => {
  const envelope = { v: 1, id: 'abc', question: '今天天氣？', createdAt: 123 }
  assert.deepEqual(parseDollEnvelope(JSON.stringify(envelope)), envelope)
  assert.equal(parseDollEnvelope('{"v":2}'), null)
  assert.equal(parseDollEnvelope('not json'), null)
  assert.match(dollMessage('今天天氣？'), /今天天氣？/)
  assert.deepEqual(dollAnswerView({ status: 'pending', createdAt: 0 }, 1), { status: 'pending' })
  assert.deepEqual(
    dollAnswerView({ status: 'pending', createdAt: 0 }, dollAnswerTimeoutMs + 1),
    { status: 'error', error: 'timeout' },
  )
  assert.deepEqual(
    dollAnswerView({ status: 'done', answer: '晴天', createdAt: 0, finishedAt: 5 }, 10),
    { status: 'done', answer: '晴天' },
  )
})

test('doll ask is authenticated, validated and pollable', async (t) => {
  const worker = await startConfiguredWorker(undefined, { DOLL_TOKEN: dollToken })
  t.after(() => worker.close())
  const ask = (token: string | null, body: unknown) =>
    fetch(new URL('/v1/doll/ask', worker.url), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      body: JSON.stringify(body),
    })
  const answer = (id: string, token = dollToken) =>
    fetch(new URL('/v1/doll/answer?id=' + id, worker.url), {
      headers: { Authorization: 'Bearer ' + token },
    })

  assert.equal((await ask(null, { question: 'hi' })).status, 401)
  assert.equal((await ask('wrong', { question: 'hi' })).status, 401)
  assert.equal((await ask('HOOK_TOKEN-test', { question: 'hi' })).status, 401)
  assert.equal((await ask(dollToken, {})).status, 400)
  assert.equal((await ask(dollToken, { question: '   ' })).status, 400)
  assert.equal((await ask(dollToken, { question: 'x'.repeat(4001) })).status, 400)

  const received = await ask(dollToken, { question: '今天有什麼重要信？' })
  assert.equal(received.status, 202)
  const { id } = await received.json() as { id: string }
  assert.match(id, /^[0-9a-f-]{36}$/)

  // No Muse VM is reachable in the fixture, so the answer stays pending
  // (or errors if delivery already gave up); it must never 404 or crash.
  const polled = await answer(id)
  assert.equal(polled.status, 200)
  const view = await polled.json() as { status: string }
  assert.ok(['pending', 'error'].includes(view.status), view.status)

  assert.equal((await answer(id, 'wrong')).status, 401)
  assert.equal((await answer('not-a-uuid')).status, 400)
  assert.equal((await answer(crypto.randomUUID())).status, 404)
})

test('doll routes report 503 when DOLL_TOKEN is not configured', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.close())
  const response = await fetch(new URL('/v1/doll/ask', worker.url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer anything' },
    body: JSON.stringify({ question: 'hi' }),
  })
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { status: 'error', error: 'doll_not_configured' })
})
