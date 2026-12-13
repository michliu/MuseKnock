// Deferred answers (spec 8.1): when Muse is slow, the Reply token carries a notice
// and the answer waits until the chat taps 「取回回答」, which brings a fresh token.
import type { LineMessage } from './api.ts'
import type { PendingAnswer } from './state.ts'
import { quickReply } from './send.ts'

export const retrieveKeyword = '取回回答'
export const retrieveButton = [{ label: retrieveKeyword, text: retrieveKeyword }]
export const slowNoticeText = `回答較長，完成後點「${retrieveKeyword}」即可取回。`
export const stillWritingText = '還在寫，請稍後再點一次。'
export const nothingPendingText = '目前沒有待取回的回答。'
export const noAnswerText = '（Muse 沒有產生回答）'
/** Margin before the 50 s Reply window closes, so the notice still makes it. */
export const noticeMarginMs = 5_000

export function slowAt(receivedAt: number, window: number) {
  return receivedAt + Math.max(window - noticeMarginMs, window / 2)
}

export const notice = (text: string): LineMessage => ({ type: 'text', text, quickReply: quickReply(retrieveButton) })

export type RetrievePlan =
  | { kind: 'answer'; eventId: string; messages: LineMessage[]; more: boolean }
  | { kind: 'writing' }
  | { kind: 'nothing' }

/** Oldest finished answer first; otherwise tell whether something is still being written. */
export function planRetrieve(pending: PendingAnswer[]): RetrievePlan {
  const ready = pending.find((p) => p.messages)
  if (ready?.messages) return { kind: 'answer', eventId: ready.eventId, messages: ready.messages, more: pending.length > 1 }
  return pending.length ? { kind: 'writing' } : { kind: 'nothing' }
}
