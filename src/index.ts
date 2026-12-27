import { Hono, type MiddlewareHandler } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { z } from 'zod'
import { identifier } from './identifiers.ts'
import { museDeviceSchema, sideChatId } from './muse-device.ts'
import { bearerAuth } from 'hono/bearer-auth'
import { timingSafeEqual } from 'hono/utils/buffer'
import { distinctBearerTokens } from './bearer-tokens.ts'
import { browserSetupHeaders, browserSetupPage, setupFailureText, setupLanguage } from './browser-setup-page.ts'
import { handleMcp, type McpRole } from './mcp.ts'
import { registerProvider } from './provider.ts'
import { settingsHeaders, settingsLanding, settingsPage } from './settings-page.ts'
import { github } from './providers/github.ts'
import { line } from './providers/line.ts'
import { slack } from './providers/slack.ts'
import { telegram } from './providers/telegram.ts'
import { twilio } from './providers/twilio.ts'
import { wecom } from './providers/wecom.ts'
import { x } from './providers/x.ts'
import { dollMaxQuestionChars } from './doll.ts'
import { customWebhook, inbox, type WorkerEnv } from './webhook.ts'
import { contentDisposition } from './line/files.ts'

export { Inbox } from './inbox.ts'

const app = new Hono<WorkerEnv>()

const matches = (token: string, secret: string | undefined) =>
  secret ? timingSafeEqual(token, secret) : false

const checkTokenRoles: MiddlewareHandler<WorkerEnv> = async (c, next) => {
  if (!distinctBearerTokens(c.env)) {
    return c.text('Use distinct tokens for Telegram, the custom webhook and each MCP role.', 503)
  }
  return next()
}

registerProvider(app, 'github', github)
registerProvider(app, 'line', line)
registerProvider(app, 'slack', slack)
app.use('/v1/hooks/telegram', checkTokenRoles)
registerProvider(app, 'telegram', telegram)
registerProvider(app, 'twilio', twilio)
registerProvider(app, 'wecom', wecom, ['GET', 'POST'])
registerProvider(app, 'x', x, ['GET', 'POST'])

app.post(
  '/v1/hooks/custom',
  bodyLimit({ maxSize: 32 * 1024 }),
  checkTokenRoles,
  bearerAuth<WorkerEnv>({ verifyToken: (token, c) => matches(token, c.env.HOOK_TOKEN) }),
  customWebhook,
)

// Doll provider (doll-worker.md): FloatLayer asks, Muse answers in the
// dedicated side chat, the app polls /v1/doll/answer with the returned id.
const dollAuth = bearerAuth<WorkerEnv>({ verifyToken: (token, c) => matches(token, c.env.DOLL_TOKEN) })
const dollConfigured: MiddlewareHandler<WorkerEnv> = async (c, next) => {
  if (!c.env.DOLL_TOKEN) return c.json({ status: 'error', error: 'doll_not_configured' }, 503)
  return next()
}
app.post(
  '/v1/doll/ask',
  bodyLimit({ maxSize: 32 * 1024 }),
  checkTokenRoles,
  dollConfigured,
  dollAuth,
  async (c) => {
    const body: unknown = await c.req.json().catch(() => null)
    const question = body && typeof body === 'object' && 'question' in body
      ? (body as { question: unknown }).question : null
    if (typeof question !== 'string' || !question.trim() || question.length > dollMaxQuestionChars)
      return c.json({ status: 'error', error: 'invalid_question' }, 400)
    const result = await inbox(c.env).dollAsk(question.trim())
    if ('error' in result) {
      const status = result.error === 'rate_limited' ? 429 : 503
      if (status === 429) c.header('Retry-After', '60')
      return c.json({ status: 'error', error: result.error }, status)
    }
    return c.json({ id: result.id }, 202)
  },
)
app.get('/v1/doll/answer', checkTokenRoles, dollConfigured, dollAuth, async (c) => {
  const id = c.req.query('id')?.toLowerCase() ?? ''
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id))
    return c.json({ status: 'error', error: 'invalid_id' }, 400)
  const answer = await inbox(c.env).dollAnswer(id)
  return answer ? c.json(answer) : c.json({ status: 'error', error: 'not_found' }, 404)
})

const pairingInput = museDeviceSchema.omit({ access: true }).extend({
  replaces: z.string().regex(/^[0-9a-f]{64}$/).optional(),
}).strict()
const adminAuth = bearerAuth<WorkerEnv>({ verifyToken: (token, c) => matches(token, c.env.MCP_ADMIN_TOKEN) })
const setup = new Hono<WorkerEnv>()
setup.use('*', checkTokenRoles, adminAuth)
setup.post('/', bodyLimit({ maxSize: 32 * 1024 }), async (c) => {
  const data = pairingInput.safeParse(await c.req.json().catch(() => null))
  if (!data.success) return c.text('Invalid pairing.', 400)
  const { replaces, ...device } = data.data
  const result = await inbox(c.env).importPairing(device, replaces)
  if (result === 'rejected') return c.text('Muse rejected the device credentials. Authorize again.', 422)
  if (result === 'upstream_unavailable') return c.text('Muse credential verification is unavailable. Retry.', 503)
  if (result === 'wrong_node') return c.text('Use the node ID provided by this Worker.', 409)
  if (result === 'already_paired') return c.text('This Worker already has a pairing.', 409)
  if (result === 'unavailable') return c.text('Credential storage unavailable. Retry and check the Worker encryption key if the problem persists.', 503)
  return c.body(null, 204)
})
app.route('/v1/setup/pairing', setup)

app.post('/v1/setup/reset', checkTokenRoles, adminAuth, async c => {
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'no-referrer')
  if (c.req.header('Origin') && c.req.header('Origin') !== new URL(c.req.url).origin)
    return c.text('Forbidden origin', 403)
  const result = await inbox(c.env).resetSetup()
  if (result === 'managed_by_secrets') return c.text('Remove MUSE_NODE_ID and MUSE_REFRESH_TOKEN secrets before resetting.', 409)
  if (result === 'unavailable') return c.text('Credential storage unavailable.', 503)
  return c.body(null, 204)
})

const browser = new Hono<WorkerEnv>()
browser.use('*', async (c, next) => {
  for (const [name, value] of Object.entries(browserSetupHeaders)) c.header(name, value)
  if (c.req.method === 'POST' && c.req.header('Origin') !== new URL(c.req.url).origin)
    return c.text(setupFailureText(setupLanguage(c.req.raw), 'origin'), 403)
  return next()
})
browser.get('/:ticket', async c => {
  const view = await inbox(c.env).browserSetupTicket(c.req.param('ticket'))
  return view ? c.html(browserSetupPage(view, true, setupLanguage(c.req.raw))) : c.text(setupFailureText(setupLanguage(c.req.raw), 'link'), 410)
})
browser.post('/:ticket', bodyLimit({ maxSize: 4 * 1024 }), async c => {
  if (!c.req.header('Content-Type')?.startsWith('application/x-www-form-urlencoded'))
    return c.text(setupFailureText(setupLanguage(c.req.raw), 'form'), 415)
  const form = await c.req.parseBody()
  const contact = typeof form.contact === 'string' ? form.contact.trim() : ''
  const region = typeof form.region === 'string' ? form.region.trim().toUpperCase() : ''
  if (!contact || contact.length > 256 || (region && !/^[A-Z]{2}$/.test(region)))
    return c.text(setupFailureText(setupLanguage(c.req.raw), 'contact'), 400)
  const sessionToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')
  const view = await inbox(c.env).beginBrowserSetup(c.req.param('ticket'), sessionToken, contact, region)
  if (!view) return c.text(setupFailureText(setupLanguage(c.req.raw), 'link'), 410)
  c.header('Set-Cookie', `__Host-museknock-setup=${sessionToken}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=600`)
  return c.redirect(`/v1/setup/browser?lang=${setupLanguage(c.req.raw)}`, 303)
})
const setupCookie = (request: Request) => request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-museknock-setup=([0-9a-f]{64})(?:;|$)/)?.[1]
browser.get('/', async c => {
  const token = setupCookie(c.req.raw)
  const view = token ? await inbox(c.env).browserSetupSession(token) : null
  return view ? c.html(browserSetupPage(view, false, setupLanguage(c.req.raw))) : c.text(setupFailureText(setupLanguage(c.req.raw), 'session'), 410)
})
browser.post('/', bodyLimit({ maxSize: 4 * 1024 }), async c => {
  if (!c.req.header('Content-Type')?.startsWith('application/x-www-form-urlencoded'))
    return c.text(setupFailureText(setupLanguage(c.req.raw), 'form'), 415)
  const token = setupCookie(c.req.raw)
  if (!token) return c.text(setupFailureText(setupLanguage(c.req.raw), 'session'), 410)
  const form = await c.req.parseBody()
  const action = typeof form.action === 'string' ? form.action : ''
  const value = action === 'password' ? form.password : action === 'send_code' ? '' : form.code
  if (!['password', 'otp', 'two_factor', 'send_code'].includes(action) ||
      typeof value !== 'string' || (action !== 'send_code' && !value) || value.length > 1024)
    return c.text(setupFailureText(setupLanguage(c.req.raw), 'step'), 400)
  const view = await inbox(c.env).advanceBrowserSetup(token, action, value)
  return view ? c.redirect(`/v1/setup/browser?lang=${setupLanguage(c.req.raw)}`, 303) : c.text(setupFailureText(setupLanguage(c.req.raw), 'session'), 410)
})
app.route('/v1/setup/browser', browser)

const settings = new Hono<WorkerEnv>()
settings.use('*', async (c, next) => {
  for (const [name, value] of Object.entries(settingsHeaders)) c.header(name, value)
  if (c.req.method === 'POST') {
    const origin = c.req.header('Origin')
    const fetchSite = c.req.header('Sec-Fetch-Site')
    const sameOrigin = origin === new URL(c.req.url).origin && (fetchSite === undefined || fetchSite === 'same-origin')
    if (!sameOrigin && !(origin === 'null' && fetchSite === 'same-origin'))
      return c.text('Forbidden origin', 403)
  }
  return next()
})
const settingsCookie = (request: Request) =>
  request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-museknock-settings=([0-9a-f]{64})(?:;|$)/)?.[1]
settings.get('/:ticket', async c => {
  const ticket = await inbox(c.env).settingsTicket(c.req.param('ticket'))
  return ticket ? c.html(settingsLanding(ticket.expiresAt, setupLanguage(c.req.raw))) : c.text('Settings link expired', 410)
})
settings.post('/:ticket', bodyLimit({ maxSize: 1024 }), async c => {
  if (!c.req.header('Content-Type')?.startsWith('application/x-www-form-urlencoded'))
    return c.text('Expected a form', 415)
  const sessionToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), byte => byte.toString(16).padStart(2, '0')).join('')
  const opened = await inbox(c.env).openSettings(c.req.param('ticket'), sessionToken)
  if (!opened) return c.text('Settings link expired', 410)
  c.header('Set-Cookie', `__Host-museknock-settings=${sessionToken}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.max(1, Math.ceil((opened.expiresAt - Date.now()) / 1000))}`)
  return c.redirect(`/v1/setup/settings?lang=${setupLanguage(c.req.raw)}`, 303)
})
settings.get('/', async c => {
  const token = settingsCookie(c.req.raw)
  const session = token && await inbox(c.env).settingsSession(token)
  if (!session) return c.text('Settings session expired', 410)
  const [chats, sources] = await Promise.all([inbox(c.env).listSideChats(), inbox(c.env).sources()])
  return c.html(settingsPage(chats, sources, session.expiresAt, setupLanguage(c.req.raw), new URL(c.req.url).origin,
    c.req.query('saved') === '1' ? 'saved' : undefined, undefined, c.req.query('source')))
})
const settingsName = z.string().trim().min(1).max(64).regex(/^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]*$/u)
const settingsSource = z.string().regex(identifier)
settings.post('/', bodyLimit({ maxSize: 4 * 1024 }), async c => {
  if (!c.req.header('Content-Type')?.startsWith('application/x-www-form-urlencoded'))
    return c.text('Expected a form', 415)
  const token = settingsCookie(c.req.raw)
  const session = token && await inbox(c.env).settingsSession(token)
  if (!session) return c.text('Settings session expired', 410)
  const stub = inbox(c.env)
  const fail = async (notice: 'invalid' | 'noEvents' | 'unavailable', status: 400 | 422, detail?: string) => {
    const [chats, sources] = await Promise.all([stub.listSideChats(), stub.sources()])
    return c.html(settingsPage(chats, sources, session.expiresAt, setupLanguage(c.req.raw), new URL(c.req.url).origin, notice, detail, one('source')), status)
  }
  const form = new URLSearchParams(await c.req.text())
  const one = (name: string) => {
    const values = form.getAll(name)
    return values.length === 1 ? values[0] : undefined
  }
  const action = one('action')
  if (action === 'register_chat') {
    const name = settingsName.safeParse(one('name'))
    const chat = one('sessionId')
    if (!name.success || !chat || !sideChatId.test(chat)) return fail('invalid', 400)
    const result = await stub.registerSideChat(name.data, chat)
    if ('error' in result) return fail('unavailable', 422, result.error)
  } else if (action === 'select_chat') {
    const name = settingsName.safeParse(one('name'))
    if (!name.success) return fail('invalid', 400)
    const result = await stub.setActiveSideChat(name.data)
    if ('error' in result) return fail('unavailable', 422, result.error)
  } else if (action === 'pause_source') {
    const source = settingsSource.safeParse(one('source'))
    const paused = one('paused')
    if (!source.success || (paused !== 'true' && paused !== 'false')) return fail('invalid', 400)
    await stub.setPaused(source.data, paused === 'true')
  } else if (action === 'filter_source') {
    const source = settingsSource.safeParse(one('source'))
    const mode = one('mode')
    const other = one('otherTypes')
    const types = mode === 'all' ? [] : mode === 'selected' && other !== undefined
      ? [...form.getAll('type'), ...(other ? other.split(',').map(type => type.trim()) : [])] : null
    if (!source.success || !types || types.length > 64 || types.some(type => !identifier.test(type)))
      return fail('invalid', 400)
    if (mode === 'selected' && !types.length) return fail('noEvents', 400)
    await stub.setFilter(source.data, types)
  } else return fail('invalid', 400)
  const source = action === 'pause_source' || action === 'filter_source' ? `&source=${encodeURIComponent(one('source')!)}` : ''
  return c.redirect(`/v1/setup/settings?lang=${setupLanguage(c.req.raw)}&saved=1${source}`, 303)
})
app.route('/v1/setup/settings', settings)

type McpEnv = WorkerEnv & { Variables: { role: McpRole } }
const mcp = new Hono<McpEnv>()
mcp.use('*', checkTokenRoles)
mcp.use(
  '*',
  bearerAuth<McpEnv>({
    verifyToken: async (token, c) => {
      if (await matches(token, c.env.MCP_ADMIN_TOKEN)) c.set('role', 'admin')
      else if (await matches(token, c.env.MCP_RECOVERY_TOKEN)) c.set('role', 'recovery')
      else if (await matches(token, c.env.MCP_TOKEN)) c.set('role', 'read')
      else return false
      return true
    },
  }),
)
mcp.all('/', (c) => handleMcp(c.req.raw, inbox(c.env), c.get('role')))
app.route('/mcp', mcp)

// Group file downloads (spec 7.5): a 10-minute token from /files or list_line_files. Every miss is a bare 404.
app.get('/v1/files/:token', async (c) => {
  const token = c.req.param('token')
  const bucket = c.env.LINE_FILES
  if (!bucket || !/^[A-Za-z0-9_-]{20,64}$/.test(token)) return c.notFound()
  const file = await inbox(c.env).resolveFileLink(token)
  const object = file && await bucket.get(file.key)
  if (!file || !object) return c.notFound()
  return new Response(object.body, {
    headers: {
      'Content-Type': file.contentType ?? object.httpMetadata?.contentType ?? 'application/octet-stream',
      'Content-Length': String(object.size),
      'Content-Disposition': contentDisposition(file.fileName),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  })
})

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: WorkerEnv['Bindings']) {
    // Waking the inbox also resumes a held backlog after a configuration-only deployment.
    await inbox(env).pollSources()
  },
} satisfies ExportedHandler<WorkerEnv['Bindings']>
