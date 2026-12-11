// LINE tables (spec 11), kept apart from the upstream schema in src/store.ts.
import type { LineMessage } from './api.ts'

export const pushMonthlyCap = 180
const historyLifetime = 7 * 24 * 60 * 60 * 1000
const taipeiOffsetMs = 8 * 60 * 60 * 1000 // Asia/Taipei has no daylight saving time.

export function taipeiMonth(t: number) {
  return new Date(t + taipeiOffsetMs).toISOString().slice(0, 7)
}

/** The part of a Durable Object's SqlStorage this module uses. */
export type Sql = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  exec<T extends Record<string, any>>(query: string, ...bindings: any[]): { toArray(): T[] }
}

export type DeliveryOutcome = 'reply' | 'push' | 'cap_reached' | 'timeout' | 'no_answer' | 'failed'

export class LineState {
  constructor(private readonly sql: Sql) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS line_bindings (
        line_id      TEXT PRIMARY KEY,
        line_type    TEXT NOT NULL,
        side_chat_id TEXT NOT NULL,
        label        TEXT,
        is_default   INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS line_allowed_groups (
        group_id   TEXT PRIMARY KEY,
        label      TEXT NOT NULL UNIQUE COLLATE NOCASE,
        allowed_by TEXT NOT NULL,
        allowed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_delivery_state (
        webhook_event_id TEXT PRIMARY KEY,
        line_id          TEXT NOT NULL,
        reply_token      TEXT,
        received_at      INTEGER NOT NULL,
        reply_used       INTEGER NOT NULL DEFAULT 0,
        finished_at      INTEGER,
        outcome          TEXT
      );
      CREATE TABLE IF NOT EXISTS line_push_counter (
        month        TEXT PRIMARY KEY,
        used         INTEGER NOT NULL DEFAULT 0,
        last_push_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS line_push_queue (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        line_id   TEXT NOT NULL,
        messages  TEXT NOT NULL,
        queued_at INTEGER NOT NULL
      );
    `)
  }

  prune(now: number) {
    this.sql.exec('DELETE FROM line_delivery_state WHERE received_at < ?', now - historyLifetime)
  }

  beginDelivery(eventId: string, lineId: string, replyToken: string | undefined, receivedAt: number) {
    this.sql.exec(
      `INSERT INTO line_delivery_state (webhook_event_id, line_id, reply_token, received_at)
       VALUES (?, ?, ?, ?) ON CONFLICT (webhook_event_id) DO NOTHING`,
      eventId, lineId, replyToken ?? null, receivedAt,
    )
  }

  /** Claims the reply token once; returns it only if it was unused. */
  takeReplyToken(eventId: string): string | null {
    const row = this.sql.exec<{ reply_token: string | null }>(
      `UPDATE line_delivery_state SET reply_used = 1
       WHERE webhook_event_id = ? AND reply_used = 0 AND reply_token IS NOT NULL
       RETURNING reply_token`,
      eventId,
    ).toArray()[0]
    return row?.reply_token ?? null
  }

  finishDelivery(eventId: string, outcome: DeliveryOutcome, now: number) {
    this.sql.exec(
      'UPDATE line_delivery_state SET outcome = ?, finished_at = ? WHERE webhook_event_id = ?',
      outcome, now, eventId,
    )
  }

  pushUsed(month: string) {
    return this.sql.exec<{ used: number }>('SELECT used FROM line_push_counter WHERE month = ?', month)
      .toArray()[0]?.used ?? 0
  }

  setPushUsed(month: string, used: number, now: number) {
    this.sql.exec(
      `INSERT INTO line_push_counter (month, used, last_push_at) VALUES (?, ?, ?)
       ON CONFLICT (month) DO UPDATE SET used = MAX(used, excluded.used), last_push_at = excluded.last_push_at`,
      month, used, now,
    )
  }

  queuePush(lineId: string, messages: LineMessage[], now: number) {
    this.sql.exec(
      'INSERT INTO line_push_queue (line_id, messages, queued_at) VALUES (?, ?, ?)',
      lineId, JSON.stringify(messages), now,
    )
  }

  queuedPushes() {
    return this.sql.exec<{ id: number; line_id: string; messages: string; queued_at: number }>(
      'SELECT id, line_id, messages, queued_at FROM line_push_queue ORDER BY id',
    ).toArray().map((row) => ({
      id: row.id, lineId: row.line_id, queuedAt: row.queued_at,
      messages: JSON.parse(row.messages) as LineMessage[],
    }))
  }

  dropQueuedPush(id: number) {
    this.sql.exec('DELETE FROM line_push_queue WHERE id = ?', id)
  }

  allowedGroupIds() {
    return new Set(this.sql.exec<{ group_id: string }>('SELECT group_id FROM line_allowed_groups').toArray()
      .map((row) => row.group_id))
  }

  groupByLabel(label: string) {
    return this.sql.exec<{ group_id: string }>(
      'SELECT group_id FROM line_allowed_groups WHERE label = ? COLLATE NOCASE', label.trim(),
    ).toArray()[0]?.group_id ?? null
  }

  allowedGroupLabels() {
    return this.sql.exec<{ label: string; group_id: string }>(
      'SELECT label, group_id FROM line_allowed_groups ORDER BY label',
    ).toArray()
  }
}
