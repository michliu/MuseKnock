// LINE tables (spec 11), kept apart from the upstream schema in src/store.ts.
import type { LineMessage } from './api.ts'

export const pushMonthlyCap = 180
const historyLifetime = 7 * 24 * 60 * 60 * 1000
/** Bot message IDs in groups, for reply-to-trigger (spec 7.4). */
export const botMessageLifetime = 7 * 24 * 60 * 60 * 1000
/** Group context (spec 7.4, fixed values). */
export const groupContext = { windowMs: 15 * 60 * 1000, maxMessages: 15, maxChars: 500 }

export type ContextItem = { groupId: string; userId: string; messageId: string; text: string; at: number }
export const pendingLifetime = 24 * 60 * 60 * 1000
const taipeiOffsetMs = 8 * 60 * 60 * 1000 // Asia/Taipei has no daylight saving time.

export function taipeiMonth(t: number) {
  return new Date(t + taipeiOffsetMs).toISOString().slice(0, 7)
}

/** The part of a Durable Object's SqlStorage this module uses. */
export type Sql = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  exec<T extends Record<string, any>>(query: string, ...bindings: any[]): { toArray(): T[] }
}

export type DeliveryOutcome = 'reply' | 'push' | 'cap_reached' | 'timeout' | 'no_answer' | 'failed' | 'deferred'

export type PendingAnswer = { eventId: string; messages: LineMessage[] | null; createdAt: number }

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
      CREATE TABLE IF NOT EXISTS line_pending_answers (
        webhook_event_id TEXT PRIMARY KEY,
        line_id          TEXT NOT NULL,
        messages         TEXT,
        created_at       INTEGER NOT NULL,
        ready_at         INTEGER
      );
      CREATE TABLE IF NOT EXISTS line_guided_chats (
        side_chat_id TEXT PRIMARY KEY,
        guided_at    INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_push_queue (
        id        INTEGER PRIMARY KEY AUTOINCREMENT,
        line_id   TEXT NOT NULL,
        messages  TEXT NOT NULL,
        queued_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_group_hits (
        group_id TEXT NOT NULL,
        user_id  TEXT NOT NULL,
        at       INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS line_group_hits_by_group ON line_group_hits (group_id, at);
      CREATE TABLE IF NOT EXISTS line_bot_messages (
        message_id TEXT PRIMARY KEY,
        group_id   TEXT NOT NULL,
        sent_at    INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS line_group_context (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id   TEXT NOT NULL,
        user_id    TEXT NOT NULL,
        message_id TEXT NOT NULL,
        text       TEXT NOT NULL,
        at         INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS line_group_context_by_group ON line_group_context (group_id, id);
    `)
  }

  /** True the first time a side chat is seen, then records it (spec 7.2 line-ui guide). */
  claimGuide(sideChatId: string, now: number) {
    return this.sql.exec<{ side_chat_id: string }>(
      'INSERT INTO line_guided_chats (side_chat_id, guided_at) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING side_chat_id',
      sideChatId, now,
    ).toArray().length > 0
  }

  /** Forgets a guide that never reached Muse, so the next delivery carries it again. */
  releaseGuide(sideChatId: string) {
    this.sql.exec('DELETE FROM line_guided_chats WHERE side_chat_id = ?', sideChatId)
  }

  prune(now: number) {
    this.sql.exec('DELETE FROM line_delivery_state WHERE received_at < ?', now - historyLifetime)
    this.sql.exec('DELETE FROM line_pending_answers WHERE created_at < ?', now - pendingLifetime)
    this.sql.exec('DELETE FROM line_bot_messages WHERE sent_at < ?', now - botMessageLifetime)
    this.sql.exec('DELETE FROM line_group_context WHERE at < ?', now - groupContext.windowMs)
  }

  /** An answer Muse is still writing after the slow notice (spec 8.1). */
  startPending(eventId: string, lineId: string, now: number) {
    this.sql.exec(
      `INSERT INTO line_pending_answers (webhook_event_id, line_id, created_at) VALUES (?, ?, ?)
       ON CONFLICT (webhook_event_id) DO NOTHING`,
      eventId, lineId, now,
    )
  }

  finishPending(eventId: string, messages: LineMessage[], now: number) {
    this.sql.exec(
      'UPDATE line_pending_answers SET messages = ?, ready_at = ? WHERE webhook_event_id = ?',
      JSON.stringify(messages), now, eventId,
    )
  }

  dropPending(eventId: string) {
    this.sql.exec('DELETE FROM line_pending_answers WHERE webhook_event_id = ?', eventId)
  }

  /** Oldest first. */
  pendingFor(lineId: string): PendingAnswer[] {
    return this.sql.exec<{ webhook_event_id: string; messages: string | null; created_at: number }>(
      'SELECT webhook_event_id, messages, created_at FROM line_pending_answers WHERE line_id = ? ORDER BY created_at, webhook_event_id',
      lineId,
    ).toArray().map((row) => ({
      eventId: row.webhook_event_id,
      createdAt: row.created_at,
      messages: row.messages === null ? null : JSON.parse(row.messages) as LineMessage[],
    }))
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

  bindingFor(lineId: string) {
    return this.sql.exec<{ side_chat_id: string }>(
      'SELECT side_chat_id FROM line_bindings WHERE line_id = ?', lineId,
    ).toArray()[0]?.side_chat_id ?? null
  }

  setBinding(lineId: string, lineType: string, sessionId: string, label: string) {
    this.sql.exec(
      `INSERT INTO line_bindings (line_id, line_type, side_chat_id, label) VALUES (?, ?, ?, ?)
       ON CONFLICT (line_id) DO UPDATE SET side_chat_id = excluded.side_chat_id, label = excluded.label`,
      lineId, lineType, sessionId, label,
    )
  }

  /** Allows a group, or relabels it; fails when another group holds the label. */
  allowGroup(groupId: string, label: string, by: string, now: number): 'ok' | 'label_taken' {
    const holder = this.groupByLabel(label)
    if (holder && holder !== groupId) return 'label_taken'
    this.sql.exec(
      `INSERT INTO line_allowed_groups (group_id, label, allowed_by, allowed_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (group_id) DO UPDATE SET label = excluded.label, allowed_by = excluded.allowed_by,
         allowed_at = excluded.allowed_at`,
      groupId, label.trim(), by, now,
    )
    return 'ok'
  }

  /**
   * Group rate limit (spec 7.4): records the hit and returns true when the group and the
   * member are both under their limits within the window; otherwise records nothing.
   */
  admitGroupHit(groupId: string, userId: string, now: number, limits: { windowMs: number; perGroup: number; perMember: number }) {
    this.sql.exec('DELETE FROM line_group_hits WHERE at <= ?', now - limits.windowMs)
    const row = this.sql.exec<{ total: number; mine: number }>(
      `SELECT COUNT(*) AS total, COALESCE(SUM(user_id = ?), 0) AS mine FROM line_group_hits WHERE group_id = ?`,
      userId, groupId,
    ).toArray()[0]
    if ((row?.total ?? 0) >= limits.perGroup || (row?.mine ?? 0) >= limits.perMember) return false
    this.sql.exec('INSERT INTO line_group_hits (group_id, user_id, at) VALUES (?, ?, ?)', groupId, userId, now)
    return true
  }

  /** The bot left or was removed from a group (spec 7.4): forget everything about it. */
  forgetGroup(groupId: string) {
    const wasAllowed = this.disallowGroup(groupId)
    this.sql.exec('DELETE FROM line_bindings WHERE line_id = ?', groupId)
    this.sql.exec('DELETE FROM line_pending_answers WHERE line_id = ?', groupId)
    this.sql.exec('DELETE FROM line_push_queue WHERE line_id = ?', groupId)
    this.sql.exec('DELETE FROM line_group_hits WHERE group_id = ?', groupId)
    return wasAllowed
  }

  disallowGroup(groupId: string) {
    // Context and bot message IDs exist only for allowed groups: drop them with the entry.
    this.sql.exec('DELETE FROM line_group_context WHERE group_id = ?', groupId)
    this.sql.exec('DELETE FROM line_bot_messages WHERE group_id = ?', groupId)
    return this.sql.exec<{ group_id: string }>(
      'DELETE FROM line_allowed_groups WHERE group_id = ? RETURNING group_id', groupId,
    ).toArray().length > 0
  }

  recordBotMessages(groupId: string, messageIds: string[], now: number) {
    for (const id of messageIds) {
      this.sql.exec(
        'INSERT INTO line_bot_messages (message_id, group_id, sent_at) VALUES (?, ?, ?) ON CONFLICT (message_id) DO NOTHING',
        id, groupId, now,
      )
    }
  }

  isBotMessage(groupId: string, messageId: string) {
    return this.sql.exec<{ message_id: string }>(
      'SELECT message_id FROM line_bot_messages WHERE message_id = ? AND group_id = ?', messageId, groupId,
    ).toArray().length > 0
  }

  /** Stores group text for context; callers pass only allowed groups. */
  addContext(item: ContextItem) {
    this.sql.exec(
      `INSERT INTO line_group_context (group_id, user_id, message_id, text, at)
       SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM line_group_context WHERE message_id = ?)`,
      item.groupId, item.userId, item.messageId, item.text.slice(0, groupContext.maxChars), item.at, item.messageId,
    )
  }

  /** Up to `maxMessages` earlier messages of the group within the window, oldest first. */
  contextBefore(groupId: string, messageId: string, now: number): { userId: string; text: string }[] {
    return this.sql.exec<{ user_id: string; text: string }>(
      `SELECT user_id, text FROM (
         SELECT id, user_id, text FROM line_group_context
         WHERE group_id = ? AND at >= ?
           AND id < COALESCE((SELECT id FROM line_group_context WHERE message_id = ?), 9007199254740991)
         ORDER BY id DESC LIMIT ?
       ) ORDER BY id`,
      groupId, now - groupContext.windowMs, messageId, groupContext.maxMessages,
    ).toArray().map((row) => ({ userId: row.user_id, text: row.text }))
  }

  groupLabel(groupId: string) {
    return this.sql.exec<{ label: string }>(
      'SELECT label FROM line_allowed_groups WHERE group_id = ?', groupId,
    ).toArray()[0]?.label ?? null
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
