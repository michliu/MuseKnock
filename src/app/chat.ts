// Chat room messages on their way to Muse (spec 16.3).

/** Stored as the queued event's text; Muse sees only `relay`. */
export type AppEnvelope = { app: 1; roomId: number; answerId: number; relay: string }

export const appEnvelopePrefix = '{"app":1,'
export const maxSockets = 10
export const noAnswerNote = '（Muse 沒有產生回答）'

export function parseAppEnvelope(text: string): AppEnvelope | null {
  if (!text.startsWith(appEnvelopePrefix)) return null
  try {
    const value = JSON.parse(text) as AppEnvelope
    return value.app === 1 && Number.isInteger(value.roomId) && Number.isInteger(value.answerId) && typeof value.relay === 'string'
      ? value : null
  } catch {
    return null
  }
}

/** The text handed to Muse (spec 16.3). */
export function appRelay(room: string, text: string) {
  return `[MuseKnock 聊天室「${room}」]\n${text}`
}

export type UndeliveredReason = 'limited' | 'no_chat' | 'paused' | 'not_ready' | 'retry'

export function undeliveredNote(reason: UndeliveredReason) {
  if (reason === 'limited') return '（訊息太密集，這則沒有送出。請一分鐘後再試。）'
  if (reason === 'no_chat') return '（找不到目的地 side chat，請先在設定頁選定一個。）'
  if (reason === 'paused') return '（聊天室來源目前被暫停或斷路器已開，這則沒有送出。）'
  if (reason === 'not_ready') return '（Muse 尚未配對完成，這則沒有送出。）'
  return '（暫時無法送達 Muse，稍後會自動重試。）'
}
