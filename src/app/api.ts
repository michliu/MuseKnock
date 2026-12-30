// Web chat room routes (spec 16.7): Google sign-in, the JSON API, the WebSocket and the static page.
import { Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { inbox, type WorkerEnv } from '../webhook.ts'
import {
  appConfig, beginLogin, cookie, finishLogin, loginCookie, loginLifetimeSeconds, readCookie, sessionCookie, type AppConfig,
} from './auth.ts'
import { maxMessageChars, roomName, sessionLifetime } from './state.ts'

type AppEnv = WorkerEnv & { Variables: { config: AppConfig; session: string } }

const sessionToken = (request: Request) => {
  const token = readCookie(request, sessionCookie)
  return token && /^[0-9a-f]{64}$/.test(token) ? token : undefined
}

const pageHeaders = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    "manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
}

/** Every route answers 404 until Google sign-in is configured. */
const configured: MiddlewareHandler<AppEnv> = async (c, next) => {
  const config = appConfig(c.env)
  if (!config) return c.notFound()
  c.set('config', config)
  c.header('Cache-Control', 'no-store')
  return next()
}

const sameOrigin = (request: Request) => request.headers.get('Origin') === new URL(request.url).origin

const signedIn: MiddlewareHandler<AppEnv> = async (c, next) => {
  const token = sessionToken(c.req.raw)
  if (!token || !(await inbox(c.env).appSession(token))) return c.json({ error: 'signed_out' }, 401)
  if (c.req.method !== 'GET' && !sameOrigin(c.req.raw)) return c.json({ error: 'forbidden_origin' }, 403)
  c.set('session', token)
  return next()
}

const id = (value: string) => (/^[1-9][0-9]{0,14}$/.test(value) ? Number(value) : null)

export const api = new Hono<AppEnv>()
api.use('*', configured)

api.get('/login', async (c) => {
  const { location, cookieValue } = await beginLogin(c.get('config'), new URL(c.req.url).origin)
  c.header('Set-Cookie', cookie(loginCookie, cookieValue, loginLifetimeSeconds))
  return c.redirect(location, 302)
})

api.get('/callback', async (c) => {
  const result = await finishLogin(
    c.get('config'), new URL(c.req.url).origin,
    { code: c.req.query('code'), state: c.req.query('state') },
    readCookie(c.req.raw, loginCookie), Date.now(),
  )
  c.header('Set-Cookie', cookie(loginCookie, '', 0))
  if ('error' in result) {
    if (result.error === 'unavailable') return c.text('Google 登入暫時無法使用，請稍後再試。', 503)
    return result.error === 'forbidden' ? c.text('無法登入。', 403) : c.text('登入失敗，請重新開始。', 400)
  }
  const token = await inbox(c.env).appLogin(result.sub)
  if (!token) return c.text('無法登入。', 403)
  c.header('Set-Cookie', cookie(sessionCookie, token, Math.floor(sessionLifetime / 1000)), { append: true })
  return c.redirect('/app/', 302)
})

api.post('/logout', async (c) => {
  if (!sameOrigin(c.req.raw)) return c.json({ error: 'forbidden_origin' }, 403)
  const token = sessionToken(c.req.raw)
  if (token) await inbox(c.env).appLogout(token)
  c.header('Set-Cookie', cookie(sessionCookie, '', 0))
  return c.body(null, 204)
})

api.get('/ws', async (c) => {
  const token = sessionToken(c.req.raw)
  if (!token || !(await inbox(c.env).appSession(token))) return c.json({ error: 'signed_out' }, 401)
  if (!sameOrigin(c.req.raw)) return c.json({ error: 'forbidden_origin' }, 403)
  if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') return c.text('Expected a WebSocket', 426)
  return inbox(c.env).fetch(c.req.raw)
})

api.use('*', signedIn)

api.get('/me', (c) => c.json({ email: c.get('config').ownerEmail }))

api.get('/rooms', async (c) => c.json({ rooms: await inbox(c.env).appRooms() }))

api.post('/rooms', bodyLimit({ maxSize: 1024 }), async (c) => {
  const body = await c.req.json().catch(() => null) as { name?: unknown } | null
  const name = roomName(body?.name)
  if (!name) return c.json({ error: 'invalid_name' }, 400)
  const room = await inbox(c.env).appCreateRoom(name)
  if (room === 'duplicate') return c.json({ error: 'duplicate' }, 409)
  if (room === 'full') return c.json({ error: 'full' }, 409)
  return c.json({ room }, 201)
})

api.delete('/rooms/:room', async (c) => {
  const room = id(c.req.param('room'))
  if (room === null || !(await inbox(c.env).appDeleteRoom(room))) return c.json({ error: 'not_deleted' }, 409)
  return c.body(null, 204)
})

api.get('/rooms/:room/messages', async (c) => {
  const room = id(c.req.param('room'))
  const before = c.req.query('before') === undefined ? undefined : id(c.req.query('before')!)
  if (room === null || before === null) return c.json({ error: 'invalid' }, 400)
  const messages = await inbox(c.env).appMessages(room, before)
  return messages ? c.json({ messages }) : c.json({ error: 'no_room' }, 404)
})

api.post('/rooms/:room/messages', bodyLimit({ maxSize: 64 * 1024 }), async (c) => {
  const room = id(c.req.param('room'))
  const body = await c.req.json().catch(() => null) as { text?: unknown } | null
  const text = typeof body?.text === 'string' ? body.text.trim() : ''
  if (room === null || !text || text.length > maxMessageChars) return c.json({ error: 'invalid' }, 400)
  const posted = await inbox(c.env).appPost(room, text)
  return posted ? c.json(posted, 201) : c.json({ error: 'no_room' }, 404)
})

api.delete('/rooms/:room/messages', async (c) => {
  const room = id(c.req.param('room'))
  if (room === null || !(await inbox(c.env).appClearRoom(room))) return c.json({ error: 'no_room' }, 404)
  return c.body(null, 204)
})

api.delete('/messages/:message', async (c) => {
  const message = id(c.req.param('message'))
  if (message !== null) await inbox(c.env).appDeleteMessage(message)
  return c.body(null, 204)
})

/** The single-page app. Signed-out visitors go to Google; nothing is served before sign-in. */
export const page = new Hono<AppEnv>()
page.use('*', configured)
page.get('*', async (c) => {
  if (!c.env.ASSETS) return c.notFound()
  const token = sessionToken(c.req.raw)
  if (!token || !(await inbox(c.env).appSession(token))) return c.redirect('/v1/app/login', 302)
  const asset = await c.env.ASSETS.fetch(c.req.raw)
  const response = new Response(asset.body, asset)
  for (const [name, value] of Object.entries(pageHeaders)) response.headers.set(name, value)
  response.headers.set('Cache-Control', 'no-store')
  return response
})
