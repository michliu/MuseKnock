// Slash commands (spec 9). Owner only; answered with a free Reply, never sent to Muse.
import type { LineMessage } from './api.ts'
import { quickReply } from './send.ts'

export type CommandName = 'chat' | 'allow-group' | 'disallow-group' | 'status' | 'files' | 'delfile' | 'help' | 'unknown'

export type Command = {
  name: CommandName
  arg: string
  /** The LINE chat the command was typed in: the owner's userId, a groupId or a roomId. */
  chatId: string
  chatType: 'user' | 'group' | 'room'
  replyToken?: string
  /** The Worker's public origin, for download links (spec 7.5). */
  origin?: string
}

export type SideChatEntry = { name: string; sessionId: string }

/** What /status reports (spec 9). `lineUsage` is null when LINE's quota API failed. */
export type StatusInfo = {
  pushUsed: number
  lineUsage: number | null
  cap: number
  sideChat: string | null
  pendingReady: number
  pendingWriting: number
  queuedPushes: number
  breaker: 'disabled' | 'invalid' | 'open' | 'closed'
}

export type CommandOps = {
  listChats(): SideChatEntry[]
  /** The side chat the given LINE chat currently delivers to. */
  currentSessionId(chatId: string): string | null
  bind(chatId: string, chatType: Command['chatType'], chat: SideChatEntry): void
  register(sessionId: string): Promise<SideChatEntry | { error: string }>
  groupName(groupId: string): Promise<string | null>
  allowGroup(groupId: string, label: string): 'ok' | 'label_taken'
  disallowGroup(groupId: string): boolean
  status(chatId: string): Promise<StatusInfo>
  /** The /files reply text (spec 7.5). */
  files(cmd: Command): Promise<string>
  /** Deletes a saved file; false when there is no such file. */
  deleteFile(id: number): Promise<boolean>
}

const commands = new Set<CommandName>(['chat', 'allow-group', 'disallow-group', 'status', 'files', 'delfile', 'help'])
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
const labelPattern = /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._-]{0,19}$/u

export function parseCommand(text: string): { name: CommandName; arg: string } | null {
  const match = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/i.exec(text.trim())
  if (!match) return null
  const name = match[1].toLowerCase() as CommandName
  return { name: commands.has(name) ? name : 'unknown', arg: (match[2] ?? '').trim() }
}

const text = (value: string, quick?: { label: string; text: string }[]): LineMessage =>
  quick?.length ? { type: 'text', text: value, quickReply: quickReply(quick) } : { type: 'text', text: value }

export const helpText = [
  '指令一覽：',
  '/chat：列出 side chat，可一鍵切換',
  '/chat <編號、名稱或 side chat 網址>：切換這個聊天要送去的 side chat',
  '/allow-group [標籤]：在群組中使用，允許這個群組連動',
  '/disallow-group：在群組中使用，取消這個群組的連動',
  '/status：查看本月 Push 用量、side chat 與待處理狀態',
  '/files [關鍵字]：列出群組保存的檔案與下載連結',
  '/delfile <編號>：刪除一個保存的檔案',
  '/help：顯示這份說明',
].join('\n')

function shortLabel(name: string) {
  return name.length <= 20 ? name : name.slice(0, 19) + '…'
}

async function chat(cmd: Command, ops: CommandOps): Promise<LineMessage[]> {
  const chats = ops.listChats()
  const current = ops.currentSessionId(cmd.chatId)
  if (!cmd.arg) {
    if (!chats.length) return [text('還沒有註冊任何 side chat。輸入 /chat <side chat 網址> 新增。')]
    const lines = chats.map((c, i) => `${i + 1}. ${c.name}${c.sessionId === current ? '（目前）' : ''}`)
    return [text(
      ['已註冊的 side chat：', ...lines, '', '點下方按鈕切換，或輸入 /chat <side chat 網址> 新增。'].join('\n'),
      chats.slice(0, 13).map((c) => ({ label: shortLabel(c.name), text: `/chat ${c.name}` })),
    )]
  }

  let target: SideChatEntry | undefined
  if (/^\d+$/.test(cmd.arg)) target = chats[Number(cmd.arg) - 1]
  target ??= chats.find((c) => c.name.toLowerCase() === cmd.arg.toLowerCase())
  if (!target) {
    const id = uuid.exec(cmd.arg)?.[0]
    if (!id) return [text('找不到這個 side chat。輸入 /chat 查看清單。')]
    target = chats.find((c) => c.sessionId.toLowerCase() === id.toLowerCase())
    if (!target) {
      const registered = await ops.register(id)
      if ('error' in registered) return [text('無法註冊這個 side chat，請確認網址正確且 side chat 仍存在。')]
      target = registered
    }
  }
  ops.bind(cmd.chatId, cmd.chatType, target)
  return [text(`已切換：這個聊天接下來的訊息會送到「${target.name}」。`)]
}

async function allowGroup(cmd: Command, ops: CommandOps): Promise<LineMessage[]> {
  if (cmd.chatType === 'user') return [text('請在群組中使用 /allow-group。')]
  let label = cmd.arg
  if (!label) {
    const name = cmd.chatType === 'group' ? await ops.groupName(cmd.chatId) : null
    label = (name ?? '').trim().slice(0, 20) || `${cmd.chatType}-${cmd.chatId.slice(-6)}`
  }
  if (!labelPattern.test(label) || label.toLowerCase() === 'me') {
    return [text('標籤只能使用文字、數字、空白、句點、底線或連字號，長度 1～20，且不能是 me。請用 /allow-group <標籤> 重試。')]
  }
  if (ops.allowGroup(cmd.chatId, label) === 'label_taken') {
    return [text(`標籤「${label}」已被其他群組使用，請用 /allow-group <其他標籤> 重試。`)]
  }
  return [text(`已允許這個群組連動，標籤為「${label}」。在群組中提及 @Muse 才會轉給 Muse。`)]
}

const breakerText: Record<StatusInfo['breaker'], string> = {
  disabled: '未啟用',
  invalid: '設定無效',
  open: '已跳開（投遞暫停）',
  closed: '正常',
}

export function statusText(info: StatusInfo): string {
  const line = info.lineUsage === null ? '查詢失敗' : `${info.lineUsage}`
  return [
    '目前狀態：',
    `本月 Push：${info.pushUsed}/${info.cap}（LINE 回報 ${line}）`,
    `這個聊天的 side chat：${info.sideChat ?? '未設定'}`,
    `待取回回答：${info.pendingReady} 篇可取回${info.pendingWriting ? `、${info.pendingWriting} 篇還在寫` : ''}`,
    `排隊中的主動通知：${info.queuedPushes} 則`,
    `斷路器：${breakerText[info.breaker]}`,
  ].join('\n')
}

export async function runCommand(cmd: Command, ops: CommandOps): Promise<LineMessage[]> {
  switch (cmd.name) {
    case 'chat':
      return chat(cmd, ops)
    case 'allow-group':
      return allowGroup(cmd, ops)
    case 'disallow-group':
      if (cmd.chatType === 'user') return [text('請在群組中使用 /disallow-group。')]
      return [text(ops.disallowGroup(cmd.chatId) ? '已取消這個群組的連動。' : '這個群組原本就沒有連動。')]
    case 'status':
      return [text(statusText(await ops.status(cmd.chatId)))]
    case 'files':
      return [text(await ops.files(cmd))]
    case 'delfile': {
      const id = /^#?(\d{1,9})$/.exec(cmd.arg)?.[1]
      if (!id) return [text('請用 /delfile <編號>，編號見 /files 的 #。')]
      return [text(await ops.deleteFile(Number(id)) ? `已刪除 #${id}。` : `找不到 #${id}。`)]
    }
    case 'help':
      return [text(helpText)]
    default:
      return [text('不認得的指令。輸入 /help 查看指令。')]
  }
}
