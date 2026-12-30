// MuseKnock chat room (spec 16.3). Plain DOM; every piece of text is set with textContent.

type Status = 'done' | 'queued' | 'working' | 'incomplete' | 'failed'
type Message = {
  id: number; roomId: number; author: string; replyTo: number | null; kind: string
  status: Status; text: string; createdAt: number; updatedAt: number
}
type Room = { id: number; name: string; defaultMuse: string }
type ServerEvent =
  | { type: 'message'; message: Message }
  | { type: 'delta'; id: number; roomId: number; text: string }
  | { type: 'deleted'; id: number; roomId: number }
  | { type: 'cleared'; roomId: number }
  | { type: 'rooms' }

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const shell = $('shell')
const list = $('list')
const roomsBox = $('rooms')
const draft = $<HTMLTextAreaElement>('draft')
const sendButton = $<HTMLButtonElement>('send')
const statusLine = $('status')
const roomKey = 'museknock-room'
const statusText: Record<Status, string> = {
  done: '完成', queued: '排隊中', working: '處理中', incomplete: '未完成', failed: '失敗',
}

let rooms: Room[] = []
let current: Room | undefined
let messages: Message[] = []
let hasMore = false
let socket: WebSocket | undefined
let retry = 1_000
let online = false

class SignedOut extends Error {}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/v1/app' + path, {
    ...init,
    headers: init?.body ? { 'Content-Type': 'application/json' } : undefined,
    credentials: 'same-origin',
  })
  if (response.status === 401) {
    location.href = '/v1/app/login'
    throw new SignedOut()
  }
  if (!response.ok) {
    const data = await response.json().catch(() => ({})) as { error?: string }
    throw new Error(data.error ?? String(response.status))
  }
  return response.status === 204 ? (undefined as T) : (response.json() as Promise<T>)
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

const clock = new Intl.DateTimeFormat('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false })
const day = new Intl.DateTimeFormat('zh-TW', { month: 'numeric', day: 'numeric' })
function timeOf(t: number) {
  const date = new Date(t)
  return (date.toDateString() === new Date().toDateString() ? '' : day.format(date) + ' ') + clock.format(date)
}

function nearBottom() {
  return list.scrollHeight - list.scrollTop - list.clientHeight < 120
}

function bubbleText(message: Message) {
  if (message.text) return message.text
  return message.status === 'queued' ? '排隊中…' : message.status === 'working' ? '處理中…' : ''
}

function renderMessage(message: Message) {
  const mine = message.author === 'owner'
  const row = el('div', 'msg' + (mine ? ' owner' : ''))
  row.dataset.id = String(message.id)
  const avatar = el('span', 'avatar' + (mine ? ' owner' : ''), mine ? '我' : 'M')
  avatar.setAttribute('aria-hidden', 'true')
  const body = el('div', 'body')
  const meta = el('div', 'meta')
  meta.append(el('span', 'who', mine ? '我' : '主要'), el('span', undefined, timeOf(message.createdAt)))
  if (!mine) meta.append(el('span', 'state', statusText[message.status]))
  const remove = el('button', 'del', '刪除')
  remove.type = 'button'
  remove.addEventListener('click', () => {
    if (confirm('刪除這則訊息？')) void call(`/messages/${message.id}`, { method: 'DELETE' }).catch(report)
  })
  meta.append(remove)
  const pending = !message.text && (message.status === 'queued' || message.status === 'working')
  const bubble = el('div', 'bubble' + (pending ? ' pending' : '') + (message.status === 'failed' ? ' failed' : ''), bubbleText(message))
  body.append(meta, bubble)
  row.append(avatar, body)
  return row
}

function render() {
  const stick = nearBottom()
  list.replaceChildren()
  if (hasMore) {
    const more = el('button', 'ghost more', '載入更早的訊息')
    more.type = 'button'
    more.addEventListener('click', () => void loadOlder())
    list.append(more)
  }
  if (!messages.length) list.append(el('div', 'empty', '還沒有訊息。輸入工作內容開始。'))
  for (const message of messages) list.append(renderMessage(message))
  if (stick) list.scrollTop = list.scrollHeight
}

function upsert(message: Message) {
  if (message.roomId !== current?.id) return
  const at = messages.findIndex((m) => m.id === message.id)
  const stick = nearBottom()
  if (at >= 0) {
    messages[at] = message
    list.querySelector(`[data-id="${message.id}"]`)?.replaceWith(renderMessage(message))
  } else {
    if (!messages.length) list.replaceChildren()
    messages.push(message)
    messages.sort((a, b) => a.id - b.id)
    if (messages[messages.length - 1] === message) list.append(renderMessage(message))
    else return render()
  }
  if (stick) list.scrollTop = list.scrollHeight
}

function renderRooms() {
  roomsBox.replaceChildren()
  for (const room of rooms) {
    const button = el('button', 'room', '# ' + room.name)
    button.type = 'button'
    if (room.id === current?.id) button.setAttribute('aria-current', 'true')
    button.addEventListener('click', () => void openRoom(room))
    roomsBox.append(button)
  }
  $('room-title').textContent = current ? '# ' + current.name : ''
  $<HTMLButtonElement>('room-delete').hidden = rooms.length <= 1
}

async function loadRooms() {
  rooms = (await call<{ rooms: Room[] }>('/rooms')).rooms
  const wanted = Number(localStorage.getItem(roomKey))
  const next = rooms.find((room) => room.id === (current?.id ?? wanted)) ?? rooms[0]
  if (next.id !== current?.id) await openRoom(next)
  else renderRooms()
}

async function openRoom(room: Room) {
  current = room
  localStorage.setItem(roomKey, String(room.id))
  shell.classList.remove('open')
  $('scrim').hidden = true
  renderRooms()
  messages = (await call<{ messages: Message[] }>(`/rooms/${room.id}/messages`)).messages
  hasMore = messages.length >= 100
  render()
  list.scrollTop = list.scrollHeight
}

async function loadOlder() {
  if (!current || !messages.length) return
  const older = (await call<{ messages: Message[] }>(`/rooms/${current.id}/messages?before=${messages[0].id}`)).messages
  hasMore = older.length >= 100
  const height = list.scrollHeight
  messages = [...older, ...messages]
  render()
  list.scrollTop = list.scrollHeight - height
}

function report(error: unknown) {
  if (error instanceof SignedOut) return
  const code = error instanceof Error ? error.message : ''
  const text: Record<string, string> = {
    duplicate: '已有同名的聊天室。', full: '聊天室數量已達上限。', invalid_name: '名稱需為 1 到 30 個字。',
    not_deleted: '無法刪除最後一個聊天室。', invalid: '訊息是空的或太長。',
  }
  setStatus(text[code] ?? '操作失敗，請再試一次。')
}

function setStatus(text = '') {
  statusLine.textContent = text || (online ? '' : '連線中斷，重新連線中…')
}

function connect() {
  socket = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/v1/app/ws`)
  let ping: number | undefined
  socket.addEventListener('open', () => {
    const resumed = retry > 1_000
    online = true
    retry = 1_000
    setStatus()
    ping = window.setInterval(() => socket?.readyState === WebSocket.OPEN && socket.send('ping'), 30_000)
    // Anything that happened while disconnected is fetched again.
    if (resumed && current) void openRoom(current).catch(report)
  })
  socket.addEventListener('message', (event) => {
    if (event.data === 'pong' || typeof event.data !== 'string') return
    let data: ServerEvent
    try {
      data = JSON.parse(event.data) as ServerEvent
    } catch {
      return
    }
    if (data.type === 'message') upsert(data.message)
    else if (data.type === 'delta') {
      const message = messages.find((m) => m.id === data.id)
      if (message) upsert({ ...message, status: 'working', text: data.text })
    } else if (data.type === 'deleted') {
      messages = messages.filter((m) => m.id !== data.id)
      list.querySelector(`[data-id="${data.id}"]`)?.remove()
      if (!messages.length) render()
    } else if (data.type === 'cleared') {
      if (data.roomId === current?.id) {
        messages = []
        hasMore = false
        render()
      }
    } else if (data.type === 'rooms') void loadRooms().catch(report)
  })
  socket.addEventListener('close', (event) => {
    window.clearInterval(ping)
    online = false
    if (event.code === 1008) {
      location.href = '/v1/app/login'
      return
    }
    setStatus()
    retry = Math.min(retry * 2, 30_000)
    window.setTimeout(connect, retry)
  })
}

function resize() {
  draft.style.height = 'auto'
  draft.style.height = draft.scrollHeight + 2 + 'px'
}

async function send() {
  const text = draft.value.trim()
  if (!text || !current || sendButton.disabled) return
  sendButton.disabled = true
  try {
    const posted = await call<{ question: Message; answer: Message }>(`/rooms/${current.id}/messages`, {
      method: 'POST', body: JSON.stringify({ text }),
    })
    draft.value = ''
    resize()
    setStatus()
    upsert(posted.question)
    upsert(posted.answer)
    list.scrollTop = list.scrollHeight
  } catch (error) {
    report(error)
  } finally {
    sendButton.disabled = false
    draft.focus()
  }
}

$('composer').addEventListener('submit', (event) => {
  event.preventDefault()
  void send()
})
draft.addEventListener('input', resize)
draft.addEventListener('keydown', (event) => {
  // Enter sends, except while an input method is still composing a word.
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
    event.preventDefault()
    void send()
  }
})
$('new-room').addEventListener('submit', (event) => {
  event.preventDefault()
  const input = $<HTMLInputElement>('new-room-name')
  const name = input.value.trim()
  if (!name) return
  void call<{ room: Room }>('/rooms', { method: 'POST', body: JSON.stringify({ name }) })
    .then(async ({ room }) => {
      input.value = ''
      rooms.push(room)
      await openRoom(room)
    })
    .catch(report)
})
$('room-menu').addEventListener('click', () => {
  if (current && confirm(`清空「${current.name}」的所有訊息？`))
    void call(`/rooms/${current.id}/messages`, { method: 'DELETE' }).catch(report)
})
$('room-delete').addEventListener('click', () => {
  if (!current || !confirm(`刪除聊天室「${current.name}」與其中所有訊息？`)) return
  const id = current.id
  current = undefined
  void call(`/rooms/${id}`, { method: 'DELETE' }).then(loadRooms).catch(report)
})
$('logout').addEventListener('click', () => {
  void call('/logout', { method: 'POST' }).then(() => { location.href = '/v1/app/login' }).catch(report)
})
const toggleSide = (open: boolean) => {
  shell.classList.toggle('open', open)
  $('scrim').hidden = !open
}
$('open-side').addEventListener('click', () => toggleSide(true))
$('close-side').addEventListener('click', () => toggleSide(false))
$('scrim').addEventListener('click', () => toggleSide(false))

void (async () => {
  try {
    $('me').textContent = (await call<{ email: string }>('/me')).email
    await loadRooms()
    connect()
  } catch (error) {
    report(error)
  }
})()
