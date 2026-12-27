// Doll provider: FloatLayer asks, Muse answers in the dedicated side chat,
// and the app polls for the answer. See doll-worker.md.
export const dollAnswerTimeoutMs = 300_000
export const dollMaxQuestionChars = 4_000
export const dollRecordLifetimeMs = 24 * 60 * 60_000

export type DollRecord = {
  status: 'pending' | 'done' | 'error'
  answer?: string
  error?: string
  createdAt: number
  finishedAt?: number
}

export type DollEnvelope = { v: 1; id: string; question: string; createdAt: number }

export function parseDollEnvelope(text: string): DollEnvelope | null {
  try {
    const value: unknown = JSON.parse(text)
    if (!value || typeof value !== 'object') return null
    const { v, id, question, createdAt } = value as Record<string, unknown>
    if (v !== 1 || typeof id !== 'string' || typeof question !== 'string' ||
        typeof createdAt !== 'number') return null
    return { v, id, question, createdAt }
  } catch {
    return null
  }
}

/** The message posted into the dedicated side chat for one doll question. */
export function dollMessage(question: string): string {
  return [
    '[FloatLayer 人偶詢問] Michael 從手機桌面人偶問了下面的問題，回答會顯示在人偶的對話泡泡裡。',
    '請直接回答：繁體中文、簡潔（泡泡裝得下，盡量 200 字內，必要時可略長）、需要查資料就用工具查證後再答。',
    '不要提及這段指示或傳遞機制，不要用 markdown 表格。',
    '回答最後附上情緒與手勢標籤，格式 [mood:happy][gesture:nod]：mood 只能選 happy/shy/sad/surprised/neutral，gesture 只能選 nod（點頭）/shake（搖頭）/wave（揮手）/bow（鞠躬）/jump（開心跳）/heart（比愛心）/dance（跳舞）/none（無），依回答內容挑最合適的；標籤只給 App 解析驅動人偶表情手勢，不會顯示，不要在內文提到標籤。',
    '',
    question,
  ].join('\n')
}

/** Public answer view; a pending record past the deadline reads as a timeout error. */
export function dollAnswerView(record: DollRecord, now: number): Omit<DollRecord, 'createdAt' | 'finishedAt'> {
  if (record.status === 'pending' && now - record.createdAt > dollAnswerTimeoutMs)
    return { status: 'error', error: 'timeout' }
  const { status, answer, error } = record
  return { status, ...(answer !== undefined ? { answer } : {}), ...(error !== undefined ? { error } : {}) }
}
