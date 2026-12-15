// Group file storage (spec 7.5, Phase 10): what to keep, where in R2, and how it is shown.

export const savedExtensions = new Set(['pdf', 'ppt', 'pptx', 'xls', 'xlsx', 'doc', 'docx', 'csv'])
export const maxFileBytes = 100 * 1024 * 1024
export const maxSaveAttempts = 5
export const fileLinkLifetime = 10 * 60 * 1000
export const filesListLimit = 10

export type FileStatus = 'pending' | 'saved' | 'skipped' | 'failed' | 'retracted'

export type FileEntry = {
  id: number
  groupId: string
  label: string | null
  uploader: string
  fileName: string
  fileSize: number
  receivedAt: number
  status: FileStatus
  reason: string | null
}

export function extensionOf(fileName: string) {
  const dot = fileName.lastIndexOf('.')
  return dot < 0 ? '' : fileName.slice(dot + 1).toLowerCase()
}

/** Whether a file is kept, and why not (spec 7.5). */
export function classifyFile(fileName: string, fileSize: number, storage: boolean): { save: true } | { save: false; reason: string } {
  if (!savedExtensions.has(extensionOf(fileName))) return { save: false, reason: '類型不在保存範圍' }
  if (fileSize > maxFileBytes) return { save: false, reason: '超過 100 MB' }
  if (!storage) return { save: false, reason: '未設定儲存空間' }
  return { save: true }
}

/** LINE sometimes delivers forwarded file names URL-encoded (`%E7%8E%8B…`): show them decoded. */
export function decodeFileName(fileName: string) {
  if (!/%[0-9A-Fa-f]{2}/.test(fileName)) return fileName
  try {
    return decodeURIComponent(fileName).normalize('NFC') || fileName
  } catch {
    return fileName
  }
}

/** Keeps letters, digits, CJK and a few marks so the key is readable and safe. */
export function safeFileName(fileName: string) {
  const cleaned = fileName.normalize('NFC').replace(/[^\p{L}\p{N}\p{M}._ -]+/gu, '_').replace(/\s+/g, ' ').trim()
  return (cleaned || 'file').slice(-120)
}

export function fileKey(groupId: string, messageId: string, fileName: string, receivedAt: number) {
  const month = taipeiParts(receivedAt)
  return `groups/${groupId}/${month.year}-${month.month}/${messageId}-${safeFileName(fileName)}`
}

function taipeiParts(t: number) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(t)).map((p) => [p.type, p.value]))
  return parts as Record<'year' | 'month' | 'day' | 'hour' | 'minute', string>
}

/** `2026-12-14 10:23` in Asia/Taipei. */
export function formatTime(t: number) {
  const p = taipeiParts(t)
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`
}

export function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const statusText: Record<FileStatus, string> = { pending: '保存中', saved: '已保存', skipped: '未保存', failed: '保存失敗', retracted: '已收回' }

export function statusLabel(entry: Pick<FileEntry, 'status' | 'reason'>) {
  return entry.reason && entry.status !== 'saved' ? `${statusText[entry.status]}：${entry.reason}` : statusText[entry.status]
}

/** The side chat record for one file event (spec 7.5). */
export function fileNote(label: string, entry: Pick<FileEntry, 'id' | 'uploader' | 'fileName' | 'fileSize' | 'receivedAt' | 'status' | 'reason'>) {
  const tail = entry.status === 'saved' ? '已保存。輸入 /files 取得下載連結。' : `${statusLabel(entry)}。`
  return `[MuseKnock] LINE 群組「${label}」：${entry.uploader} 於 ${formatTime(entry.receivedAt)} 上傳 #${entry.id}「${entry.fileName}」（${formatSize(entry.fileSize)}），${tail}此訊息僅為紀錄，不需回覆。`
}

/** The /files reply. `links` maps file id to a download URL for saved files. */
export function filesListText(entries: FileEntry[], links: Map<number, string>, scope: string | null, query: string) {
  const head = `${scope ? `「${scope}」` : '所有群組'}${query ? `中含「${query}」` : ''}的檔案`
  if (!entries.length) return `${head}：沒有紀錄。`
  const blocks = entries.map((e) => [
    `#${e.id} ${e.fileName}（${formatSize(e.fileSize)}）`,
    `${e.label ?? '未知群組'}｜${e.uploader}｜${formatTime(e.receivedAt)}`,
    links.get(e.id) ?? statusLabel(e),
  ].join('\n'))
  return [`${head}（新到舊，最多 ${filesListLimit} 筆；連結 10 分鐘內有效）：`, ...blocks, '刪除：/delfile <編號>'].join('\n\n')
}

export function newLinkToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export async function hashToken(token: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/** RFC 6266 / 5987: an ASCII fallback plus the UTF-8 name. */
export function contentDisposition(fileName: string) {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`
}
