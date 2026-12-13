// Creates the owner-only LINE rich menu (spec 9) and links it to LINE_OWNER_USER_ID.
// Run locally: npx tsx scripts/line-richmenu.ts   (reads .dev.vars; never runs in the Worker)
// Re-running replaces the menu: the new one is linked first, then older menus made by
// this script (same name prefix) are deleted.
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const namePrefix = 'museknock-owner'
const api = 'https://api.line.me'
const dataApi = 'https://api-data.line.me'
const image = fileURLToPath(new URL('./assets/line-richmenu.png', import.meta.url))

function devVars(): Record<string, string> {
  const vars: Record<string, string> = {}
  for (const line of readFileSync('.dev.vars', 'utf8').split('\n')) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (match) vars[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2')
  }
  return vars
}

const vars = devVars()
const token = vars.LINE_CHANNEL_ACCESS_TOKEN
const owner = vars.LINE_OWNER_USER_ID
if (!token || !owner) throw new Error('Set LINE_CHANNEL_ACCESS_TOKEN and LINE_OWNER_USER_ID in .dev.vars')

async function call(base: string, path: string, init: RequestInit = {}) {
  const response = await fetch(base + path, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, ...init.headers },
  })
  if (!response.ok) throw new Error(`${init.method ?? 'GET'} ${path}: ${response.status} ${await response.text()}`)
  return response
}

const width = 2500
const height = 843
const cell = width / 4
const actions = [
  { label: '取回回答', text: '取回回答' },
  { label: '切換對話', text: '/chat' },
  { label: '狀態', text: '/status' },
  { label: '說明', text: '/help' },
]
const menu = {
  size: { width, height },
  selected: true,
  name: `${namePrefix}-${new Date().toISOString().slice(0, 19)}`,
  chatBarText: '選單',
  areas: actions.map((action, i) => ({
    bounds: { x: i * cell, y: 0, width: cell, height },
    action: { type: 'message', ...action },
  })),
}

const json = { 'Content-Type': 'application/json' }
await call(api, '/v2/bot/richmenu/validate', { method: 'POST', headers: json, body: JSON.stringify(menu) })
const { richMenuId } = await (await call(api, '/v2/bot/richmenu', {
  method: 'POST', headers: json, body: JSON.stringify(menu),
})).json() as { richMenuId: string }
console.log('created', richMenuId)

await call(dataApi, `/v2/bot/richmenu/${richMenuId}/content`, {
  method: 'POST', headers: { 'Content-Type': 'image/png' }, body: readFileSync(image),
})
console.log('uploaded image')

await call(api, `/v2/bot/user/${owner}/richmenu/${richMenuId}`, { method: 'POST' })
console.log('linked to owner')

const { richmenus } = await (await call(api, '/v2/bot/richmenu/list')).json() as {
  richmenus: { richMenuId: string; name: string }[]
}
for (const old of richmenus) {
  if (old.richMenuId !== richMenuId && old.name.startsWith(namePrefix)) {
    await call(api, `/v2/bot/richmenu/${old.richMenuId}`, { method: 'DELETE' })
    console.log('deleted old', old.richMenuId)
  }
}
