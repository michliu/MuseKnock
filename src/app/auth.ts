// Google sign-in for the web chat room (spec 16.2): OpenID Connect authorization code flow with PKCE.
// Only the configured owner's account is accepted.

export type AppBindings = {
  GOOGLE_CLIENT_ID?: string
  GOOGLE_CLIENT_SECRET?: string
  APP_OWNER_EMAIL?: string
  ASSETS?: Fetcher
}

export type AppConfig = { clientId: string; clientSecret: string; ownerEmail: string }

export const loginCookie = '__Host-museknock-oauth'
export const sessionCookie = '__Host-museknock-app'
export const loginLifetimeSeconds = 600
const authorizeUrl = 'https://accounts.google.com/o/oauth2/v2/auth'
const tokenUrl = 'https://oauth2.googleapis.com/token'
const issuers = new Set(['https://accounts.google.com', 'accounts.google.com'])

/** The web app is off (every route answers 404) until all three settings exist. */
export function appConfig(env: AppBindings): AppConfig | null {
  const clientId = env.GOOGLE_CLIENT_ID?.trim()
  const clientSecret = env.GOOGLE_CLIENT_SECRET?.trim()
  const ownerEmail = env.APP_OWNER_EMAIL?.trim().toLowerCase()
  return clientId && clientSecret && ownerEmail ? { clientId, clientSecret, ownerEmail } : null
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)))

function decodeBase64url(value: string) {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/')
  return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(padded), (c) => c.charCodeAt(0)))
}

export function readCookie(request: Request, name: string) {
  for (const part of (request.headers.get('Cookie') ?? '').split(';')) {
    const at = part.indexOf('=')
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim()
  }
  return undefined
}

export function cookie(name: string, value: string, maxAgeSeconds: number) {
  return `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}`
}

type Pending = { state: string; nonce: string; verifier: string }

/** Starts a login: where to send the browser, and the short-lived cookie that ties the callback to it. */
export async function beginLogin(config: AppConfig, origin: string) {
  const pending: Pending = { state: random(), nonce: random(), verifier: random() }
  const challenge = base64url(new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pending.verifier)),
  ))
  const location = new URL(authorizeUrl)
  location.search = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: origin + '/v1/app/callback',
    response_type: 'code',
    scope: 'openid email',
    state: pending.state,
    nonce: pending.nonce,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString()
  return { location: location.toString(), cookieValue: base64url(new TextEncoder().encode(JSON.stringify(pending))) }
}

function parsePending(value: string | undefined): Pending | null {
  if (!value || value.length > 1024) return null
  try {
    const data = JSON.parse(decodeBase64url(value)) as Partial<Pending>
    return typeof data.state === 'string' && typeof data.nonce === 'string' && typeof data.verifier === 'string'
      ? { state: data.state, nonce: data.nonce, verifier: data.verifier } : null
  } catch {
    return null
  }
}

export type LoginResult = { sub: string } | { error: 'invalid' | 'forbidden' | 'unavailable' }

/**
 * Finishes a login. The ID token comes straight from Google's token endpoint over TLS, which
 * OpenID Connect Core 3.1.3.7 accepts in place of checking its signature; every claim is checked.
 */
export async function finishLogin(
  config: AppConfig,
  origin: string,
  query: { code?: string; state?: string },
  cookieValue: string | undefined,
  now: number,
  request: typeof fetch = fetch,
): Promise<LoginResult> {
  const pending = parsePending(cookieValue)
  if (!pending || !query.code || query.code.length > 2048 || !query.state || query.state !== pending.state)
    return { error: 'invalid' }
  let data: unknown
  try {
    const response = await request(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: query.code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: origin + '/v1/app/callback',
        code_verifier: pending.verifier,
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(15_000),
    })
    if (response.status >= 500) return { error: 'unavailable' }
    if (!response.ok) return { error: 'invalid' }
    data = await response.json()
  } catch {
    return { error: 'unavailable' }
  }
  const idToken = data && typeof data === 'object' && 'id_token' in data ? data.id_token : undefined
  if (typeof idToken !== 'string') return { error: 'invalid' }
  let claims: Record<string, unknown>
  try {
    claims = JSON.parse(decodeBase64url(idToken.split('.')[1] ?? '')) as Record<string, unknown>
  } catch {
    return { error: 'invalid' }
  }
  const { iss, aud, exp, nonce, sub, email, email_verified: verified } = claims
  if (typeof iss !== 'string' || !issuers.has(iss) || aud !== config.clientId) return { error: 'invalid' }
  if (typeof exp !== 'number' || exp * 1000 <= now || nonce !== pending.nonce) return { error: 'invalid' }
  if (typeof sub !== 'string' || !/^[!-~]{1,255}$/.test(sub)) return { error: 'invalid' }
  if (verified !== true || typeof email !== 'string' || email.toLowerCase() !== config.ownerEmail)
    return { error: 'forbidden' }
  return { sub }
}
