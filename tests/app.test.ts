import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Response } from 'miniflare'
import { appRelay, parseAppEnvelope } from '../src/app/chat.ts'
import { AppState, maxSessions, roomName, sessionLifetime } from '../src/app/state.ts'
import type { Sql } from '../src/line/state.ts'
import { startConfiguredWorker, waitForAssertion } from './worker.ts'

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

const settings = { GOOGLE_CLIENT_ID: 'client-id', GOOGLE_CLIENT_SECRET: 'client-key', APP_OWNER_EMAIL: 'Owner@Example.com' }
const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`

/** Google's token endpoint and Muse's account API, as the Worker sees them. */
function upstream() {
  const state: { claims: Record<string, unknown>; tokenRequests: URLSearchParams[] } = { claims: {}, tokenRequests: [] }
  const outbound = async (request: Request) => {
    const url = new URL(request.url)
    if (url.origin + url.pathname === 'https://oauth2.googleapis.com/token') {
      state.tokenRequests.push(new URLSearchParams(await request.text()))
      return Response.json({ id_token: jwt(state.claims) })
    }
    if (url.pathname === '/device_token/refresh') return Response.json({ access_token: 'access', refresh_token: 'refreshed' })
    if (url.pathname === '/fetch_vms')
      return Response.json({ vm_list: [{ vm_id: 'local-vm', vm_auth_token: 'vm-token', vm_url: 'https://vm.example' }] })
    return new Response(null, { status: 503 })
  }
  return { state, outbound }
}

const fakeConverse = [{
  name: 'fake-converse',
  setup(build: any) {
    build.onResolve({ filter: /^\.\/line\/reply\.ts$/, namespace: 'file' }, () => ({ path: 'converse', namespace: 'fake-converse' }))
    build.onLoad({ filter: /.*/, namespace: 'fake-converse' }, () => ({
      contents: `
        export async function converse(vm, nodeId, sessionId, options) {
          options.onPosted?.('sent')
          options.onAnswer?.('收到')
          await new Promise((resolve) => setTimeout(resolve, 200))
          options.onAnswer?.('收到：')
          return { outcome: 'sent', answer: '收到：' + options.message, complete: true }
        }
      `,
    }))
  },
}]

async function signIn(base: URL, mock: ReturnType<typeof upstream>, claims: Record<string, unknown> = {}, tamper?: (url: URL) => void) {
  const login = await fetch(new URL('/v1/app/login', base), { redirect: 'manual' })
  assert.equal(login.status, 302)
  const google = new URL(login.headers.get('Location')!)
  assert.equal(google.origin + google.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(google.searchParams.get('scope'), 'openid email')
  assert.equal(google.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(google.searchParams.get('redirect_uri'), base.origin + '/v1/app/callback')
  const pending = login.headers.getSetCookie()[0]
  assert.match(pending, /^__Host-museknock-oauth=[^;]+; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/)
  mock.state.claims = {
    iss: 'https://accounts.google.com', aud: 'client-id', exp: Math.floor(Date.now() / 1000) + 300,
    nonce: google.searchParams.get('nonce'), sub: 'google-sub-1', email: 'owner@example.com', email_verified: true,
    ...claims,
  }
  const callback = new URL('/v1/app/callback', base)
  callback.search = new URLSearchParams({ code: 'auth-code', state: google.searchParams.get('state')! }).toString()
  tamper?.(callback)
  const response = await fetch(callback, { redirect: 'manual', headers: { Cookie: pending.split(';')[0] } })
  const session = response.headers.getSetCookie().find((c) => c.startsWith('__Host-museknock-app=') && !c.includes('Max-Age=0'))
  return { response, cookie: session?.split(';')[0] }
}

/** A minimal WebSocket client that can send the session cookie and Origin. */
function listen(base: URL, cookie: string, origin = base.origin) {
  const events: any[] = []
  const request = httpRequest(new URL('/v1/app/ws', base), {
    headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64'), Cookie: cookie, Origin: origin,
    },
  })
  const opened = new Promise<{ status: number; close: () => void }>((resolve, reject) => {
    request.on('upgrade', (_response, socket, head) => {
      let buffer = head
      const parse = () => {
        while (buffer.length >= 2) {
          let length = buffer[1] & 0x7f
          let offset = 2
          if (length === 126) {
            if (buffer.length < 4) return
            length = buffer.readUInt16BE(2)
            offset = 4
          } else if (length === 127) {
            if (buffer.length < 10) return
            length = Number(buffer.readBigUInt64BE(2))
            offset = 10
          }
          if (buffer.length < offset + length) return
          if ((buffer[0] & 0x0f) === 1) events.push(JSON.parse(buffer.subarray(offset, offset + length).toString('utf8')))
          buffer = buffer.subarray(offset + length)
        }
      }
      socket.on('data', (data) => {
        buffer = Buffer.concat([buffer, data])
        parse()
      })
      parse()
      resolve({ status: 101, close: () => socket.destroy() })
    })
    request.on('response', (response) => {
      response.resume()
      resolve({ status: response.statusCode ?? 0, close: () => {} })
    })
    request.on('error', reject)
  })
  request.end()
  return { events, opened }
}

test('the web app answers 404 everywhere until Google sign-in is configured', async (t) => {
  const worker = await startConfiguredWorker()
  t.after(() => worker.close())
  for (const path of ['/v1/app/me', '/v1/app/login', '/v1/app/callback', '/v1/app/rooms', '/app/', '/app'])
    assert.equal((await fetch(new URL(path, worker.url), { redirect: 'manual' })).status, 404, path)
  const partly = await startConfiguredWorker(undefined, { ...settings, APP_OWNER_EMAIL: undefined })
  t.after(() => partly.close())
  assert.equal((await fetch(new URL('/v1/app/login', partly.url), { redirect: 'manual' })).status, 404)
})

test('only the owner’s verified Google account signs in, and the first account is pinned', async (t) => {
  const mock = upstream()
  const worker = await startConfiguredWorker(mock.outbound as any, settings)
  t.after(() => worker.close())
  const base = worker.url
  const get = (path: string, cookie?: string) => fetch(new URL(path, base), { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} })

  assert.equal((await get('/v1/app/me')).status, 401)
  assert.equal((await get('/v1/app/me', '__Host-museknock-app=' + 'a'.repeat(64))).status, 401)

  // A callback that does not match the login it claims to finish never reaches Google.
  assert.equal((await signIn(base, mock, {}, (url) => url.searchParams.set('state', 'other'))).response.status, 400)
  assert.equal(mock.state.tokenRequests.length, 0)
  for (const [claims, status] of [
    [{ email: 'someone@example.com' }, 403],
    [{ email_verified: false }, 403],
    [{ nonce: 'replayed' }, 400],
    [{ aud: 'another-client' }, 400],
    [{ iss: 'https://accounts.example.com' }, 400],
    [{ exp: Math.floor(Date.now() / 1000) - 1 }, 400],
  ] as const) {
    const refused = await signIn(base, mock, claims)
    assert.equal(refused.response.status, status, JSON.stringify(claims))
    assert.equal(refused.cookie, undefined)
  }

  const { response, cookie } = await signIn(base, mock)
  assert.equal(response.status, 302)
  assert.equal(response.headers.get('Location'), '/app/')
  assert.match(cookie!, /^__Host-museknock-app=[0-9a-f]{64}$/)
  const exchange = mock.state.tokenRequests.at(-1)!
  assert.equal(exchange.get('grant_type'), 'authorization_code')
  assert.equal(exchange.get('code'), 'auth-code')
  assert.equal(exchange.get('client_secret'), 'client-key')
  assert.equal(exchange.get('redirect_uri'), base.origin + '/v1/app/callback')
  assert.match(exchange.get('code_verifier')!, /^[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(await (await get('/v1/app/me', cookie)).json(), { email: 'owner@example.com' })

  // The same address on a different Google account is refused once the first one is pinned.
  assert.equal((await signIn(base, mock, { sub: 'google-sub-2' })).response.status, 403)
  assert.equal((await signIn(base, mock)).response.status, 302)

  // Writes need the page's own Origin.
  const post = (origin?: string) => fetch(new URL('/v1/app/rooms', base), {
    method: 'POST', headers: { Cookie: cookie!, 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
    body: JSON.stringify({ name: '專案' }),
  })
  assert.equal((await post()).status, 403)
  assert.equal((await post('https://evil.example')).status, 403)
  assert.equal((await post(base.origin)).status, 201)

  assert.equal((await listen(base, cookie!, 'https://evil.example').opened).status, 403)
  assert.equal((await listen(base, '__Host-museknock-app=' + 'b'.repeat(64)).opened).status, 401)

  const out = await fetch(new URL('/v1/app/logout', base), { method: 'POST', headers: { Cookie: cookie!, Origin: base.origin } })
  assert.equal(out.status, 204)
  assert.equal((await get('/v1/app/me', cookie)).status, 401)
})

test('a message is stored, sent to Muse, and its answer streams to open pages', async (t) => {
  const mock = upstream()
  const worker = await startConfiguredWorker(mock.outbound as any, settings, undefined, fakeConverse)
  t.after(() => worker.close())
  const base = worker.url
  const { cookie } = await signIn(base, mock)
  const call = async (method: string, path: string, body?: object) => {
    const response = await fetch(new URL('/v1/app' + path, base), {
      method, headers: { Cookie: cookie!, Origin: base.origin, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: response.status, data: response.status === 204 ? null : await response.json() as any }
  }

  const { data: { rooms } } = await call('GET', '/rooms')
  assert.deepEqual(rooms, [{ id: 1, name: '日常', defaultMuse: 'hub' }])
  const page = listen(base, cookie!)
  const socket = await page.opened
  assert.equal(socket.status, 101)
  t.after(() => socket.close())

  assert.equal((await call('POST', '/rooms/1/messages', { text: '  ' })).status, 400)
  assert.equal((await call('POST', '/rooms/1/messages', { text: 'x'.repeat(8001) })).status, 400)
  assert.equal((await call('POST', '/rooms/99/messages', { text: '你好' })).status, 404)
  const posted = await call('POST', '/rooms/1/messages', { text: '你好' })
  assert.equal(posted.status, 201)
  assert.equal(posted.data.question.text, '你好')
  assert.equal(posted.data.answer.status, 'queued')
  assert.equal(posted.data.answer.replyTo, posted.data.question.id)

  const relay = '[MuseKnock 聊天室「日常」]\n你好'
  await waitForAssertion(async () => {
    const { data } = await call('GET', '/rooms/1/messages')
    assert.equal(data.messages.length, 2)
    assert.equal(data.messages[1].status, 'done')
    assert.equal(data.messages[1].text, '收到：' + relay)
  })
  const answerId = posted.data.answer.id
  await waitForAssertion(() => {
    const states = page.events.filter((e) => e.type === 'message' && e.message.id === answerId).map((e) => e.message.status)
    assert.deepEqual(states, ['queued', 'working', 'done'])
  })
  assert.deepEqual(page.events.filter((e) => e.type === 'delta').map((e) => [e.id, e.text]), [[answerId, '收到'], [answerId, '收到：']])
  // Muse never sees the envelope, and the queued event is not left behind as readable text.
  const queued = (await worker.storedEvents()).filter((e) => e.type === 'message')
  assert.equal(queued.length, 1)
  assert.equal(queued[0].state, 'sent')

  // Rooms: unique names, the last one stays.
  assert.equal((await call('DELETE', '/rooms/1')).status, 409)
  assert.equal((await call('POST', '/rooms', { name: ' 專案  A ' })).data.room.name, '專案 A')
  assert.equal((await call('POST', '/rooms', { name: '專案 a' })).status, 409)
  assert.equal((await call('POST', '/rooms', { name: '' })).status, 400)
  await waitForAssertion(() => assert.ok(page.events.some((e) => e.type === 'rooms')))

  assert.equal((await call('DELETE', `/messages/${posted.data.question.id}`)).status, 204)
  assert.equal((await call('GET', '/rooms/1/messages')).data.messages.length, 1)
  assert.equal((await call('DELETE', '/rooms/1/messages')).status, 204)
  assert.deepEqual((await call('GET', '/rooms/1/messages')).data.messages, [])
  await waitForAssertion(() => {
    assert.ok(page.events.some((e) => e.type === 'deleted' && e.id === posted.data.question.id))
    assert.ok(page.events.some((e) => e.type === 'cleared' && e.roomId === 1))
  })
  assert.equal((await call('DELETE', '/rooms/2')).status, 204)
  assert.equal((await call('GET', '/rooms/2/messages')).status, 404)
})

test('a message that cannot be queued says why instead of waiting forever', async (t) => {
  const mock = upstream()
  const worker = await startConfiguredWorker(mock.outbound as any, settings, undefined, fakeConverse)
  t.after(() => worker.close())
  const { cookie } = await signIn(worker.url, mock)
  const post = async () => (await fetch(new URL('/v1/app/rooms/1/messages', worker.url), {
    method: 'POST', headers: { Cookie: cookie!, Origin: worker.url.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '問題' }),
  })).json() as Promise<any>
  const answers = []
  for (let i = 0; i < 11; i++) answers.push((await post()).answer)
  assert.equal(answers[10].status, 'failed')
  assert.match(answers[10].text, /太密集/)
  assert.ok(answers.slice(0, 10).every((a) => a.text === ''))
})

test('chat room state: sessions, rooms and messages', () => {
  const state = new AppState(memorySql())
  for (let i = 0; i <= maxSessions; i++) state.createSession('h' + i, 1_000 + i)
  assert.equal(state.hasSession('h0', 2_000), false)
  assert.equal(state.hasSession('h1', 2_000), true)
  assert.equal(state.hasSession('h1', 1_001 + sessionLifetime), false)
  state.deleteSession('h1')
  assert.equal(state.hasSession('h1', 2_000), false)

  assert.equal(state.rooms(1).length, 1)
  assert.equal(state.createRoom('日常', 2), 'duplicate')
  const room = state.createRoom('企劃', 2)
  assert.ok(typeof room === 'object' && room.id === 2)
  const first = state.addMessage({ roomId: 2, author: 'owner', replyTo: null, kind: 'text', status: 'done', text: '問' }, 10)
  const answer = state.addMessage({ roomId: 2, author: 'hub', replyTo: first.id, kind: 'answer', status: 'queued', text: '' }, 10)
  assert.equal(state.updateMessage(answer.id, { text: '答' }, 11)?.status, 'queued')
  assert.deepEqual(state.messages(2, 12).map((m) => m.text), ['問', '答'])
  assert.deepEqual(state.messages(2, 12, answer.id).map((m) => m.text), ['問'])
  assert.deepEqual(state.messages(1, 12), [])
  // An answer whose delivery was lost stops showing as in progress.
  assert.equal(state.messages(2, 11 + 71 * 60_000)[1].status, 'incomplete')
  assert.equal(state.deleteMessage(first.id)?.id, first.id)
  assert.equal(state.updateMessage(first.id, { text: 'x' }, 13), null)
  assert.equal(state.deleteRoom(2, 14), true)
  assert.equal(state.deleteRoom(1, 14), false)
  assert.equal(state.message(answer.id), null)

  assert.equal(roomName('  a   b '), 'a b')
  assert.equal(roomName('x'.repeat(31)), null)
  assert.equal(roomName(5), null)
  assert.equal(parseAppEnvelope(JSON.stringify({ app: 1, roomId: 1, answerId: 2, relay: appRelay('日常', 'hi') }))?.relay,
    '[MuseKnock 聊天室「日常」]\nhi')
  assert.equal(parseAppEnvelope('{"v":1,"lineId":"U"}'), null)
})
