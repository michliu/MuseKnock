// LINE tables (spec 11), kept apart from the upstream schema in src/store.ts.
import type { LineMessage } from './api.ts'
import { decodeFileName, type FileEntry, type FileStatus } from './files.ts'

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
      CREATE TABLE IF NOT EXISTS line_files (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id     TEXT NOT NULL,
        group_label  TEXT,
        message_id   TEXT NOT NULL UNIQUE,
        user_id      TEXT NOT NULL,
        uploader     TEXT NOT NULL,
        file_name    TEXT NOT NULL,
        file_size    INTEGER NOT NULL,
        content_type TEXT,
        received_at  INTEGER NOT NULL,
        status       TEXT NOT NULL,
        reason       TEXT,
        attempts     INTEGER NOT NULL DEFAULT 0,
        r2_key       TEXT
      );
      CREATE TABLE IF NOT EXISTS line_file_links (
        token_hash TEXT PRIMARY KEY,
        file_id    INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `)
    this.migrate()
  }

  /** Adds columns introduced after a table was first created. */
  private migrate() {
    const columns = this.sql.exec<{ name: string }>('PRAGMA table_info(line_files)').toArray().map((c) => c.name)
    if (!columns.includes('group_label')) {
      this.sql.exec('ALTER TABLE line_files ADD COLUMN group_label TEXT')
      this.sql.exec(
        `UPDATE line_files SET group_label = (SELECT label FROM line_allowed_groups g WHERE g.group_id = line_files.group_id)
         WHERE group_label IS NULL`,
      )
    }
    // Names recorded before decodeFileName existed.
    for (const row of this.sql.exec<{ id: number; file_name: string }>(
      "SELECT id, file_name FROM line_files WHERE file_name LIKE '%!%%' ESCAPE '!'",
    ).toArray()) {
      const decoded = decodeFileName(row.file_name)
      if (decoded !== row.file_name) this.sql.exec('UPDATE line_files SET file_name = ? WHERE id = ?', decoded, row.id)
    }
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

  /** Records a group file; null when this message was already recorded (redelivery). */
  addFile(file: {
    groupId: string; groupLabel: string; messageId: string; userId: string; uploader: string; fileName: string; fileSize: number
    receivedAt: number; status: FileStatus; reason: string | null; key: string | null
  }): number | null {
    const row = this.sql.exec<{ id: number }>(
      `INSERT INTO line_files (group_id, group_label, message_id, user_id, uploader, file_name, file_size, received_at, status, reason, r2_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (message_id) DO NOTHING RETURNING id`,
      file.groupId, file.groupLabel, file.messageId, file.userId, file.uploader, file.fileName, file.fileSize,
      file.receivedAt, file.status, file.reason, file.key,
    ).toArray()[0]
    return row?.id ?? null
  }

  fileEntry(id: number): FileEntry | null {
    const groupId = this.sql.exec<{ group_id: string }>('SELECT group_id FROM line_files WHERE id = ?', id).toArray()[0]?.group_id
    if (!groupId) return null
    return this.listFiles({ groupId, limit: 1_000_000 }).find((e) => e.id === id) ?? null
  }

  fileForSave(id: number) {
    return this.sql.exec<{
      message_id: string; r2_key: string; file_size: number; attempts: number; status: string
      group_label: string | null; uploader: string; file_name: string; received_at: number
    }>(
      `SELECT message_id, r2_key, file_size, attempts, status, group_label, uploader, file_name, received_at
       FROM line_files WHERE id = ?`, id,
    ).toArray()[0] ?? null
  }

  /** R2 key of a saved file, for reading its text (spec 7.6). */
  savedFileKey(id: number) {
    return this.sql.exec<{ r2_key: string }>(
      "SELECT r2_key FROM line_files WHERE id = ? AND status = 'saved' AND r2_key IS NOT NULL", id,
    ).toArray()[0]?.r2_key ?? null
  }

  /** Counts an attempt; returns the new count. */
  startFileAttempt(id: number) {
    return this.sql.exec<{ attempts: number }>(
      'UPDATE line_files SET attempts = attempts + 1 WHERE id = ? RETURNING attempts', id,
    ).toArray()[0]?.attempts ?? 0
  }

  setFileStatus(id: number, status: FileStatus, reason: string | null, contentType?: string | null) {
    this.sql.exec(
      'UPDATE line_files SET status = ?, reason = ?, content_type = COALESCE(?, content_type) WHERE id = ?',
      status, reason, contentType ?? null, id,
    )
  }

  pendingFileIds() {
    return this.sql.exec<{ id: number }>("SELECT id FROM line_files WHERE status = 'pending' ORDER BY id").toArray().map((r) => r.id)
  }

  listFiles(filter: { groupId?: string; query?: string; limit: number }): FileEntry[] {
    const where: string[] = []
    const args: unknown[] = []
    if (filter.groupId) { where.push('f.group_id = ?'); args.push(filter.groupId) }
    if (filter.query) { where.push("f.file_name LIKE ? ESCAPE '\\'"); args.push('%' + filter.query.replace(/[\\%_]/g, (c) => '\\' + c) + '%') }
    return this.sql.exec<{
      id: number; group_id: string; label: string | null; uploader: string; file_name: string
      file_size: number; received_at: number; status: FileStatus; reason: string | null
    }>(
      `SELECT f.id, f.group_id, COALESCE(g.label, f.group_label) AS label, f.uploader, f.file_name, f.file_size, f.received_at, f.status, f.reason
       FROM line_files f LEFT JOIN line_allowed_groups g ON g.group_id = f.group_id
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY f.id DESC LIMIT ?`,
      ...args, filter.limit,
    ).toArray().map((r) => ({
      id: r.id, groupId: r.group_id, label: r.label, uploader: r.uploader, fileName: r.file_name,
      fileSize: r.file_size, receivedAt: r.received_at, status: r.status, reason: r.reason,
    }))
  }

  /** Removes the record and its links; returns the R2 key to delete, or undefined when unknown. */
  deleteFile(id: number): { key: string | null } | undefined {
    const row = this.sql.exec<{ r2_key: string | null }>('DELETE FROM line_files WHERE id = ? RETURNING r2_key', id).toArray()[0]
    this.sql.exec('DELETE FROM line_file_links WHERE file_id = ?', id)
    return row ? { key: row.r2_key } : undefined
  }

  addFileLink(tokenHash: string, fileId: number, expiresAt: number) {
    this.sql.exec('INSERT INTO line_file_links (token_hash, file_id, expires_at) VALUES (?, ?, ?)', tokenHash, fileId, expiresAt)
  }

  /** A saved file behind a live link. */
  fileByLink(tokenHash: string, now: number) {
    this.sql.exec('DELETE FROM line_file_links WHERE expires_at <= ?', now)
    return this.sql.exec<{ r2_key: string; file_name: string; content_type: string | null }>(
      `SELECT f.r2_key, f.file_name, f.content_type FROM line_file_links l JOIN line_files f ON f.id = l.file_id
       WHERE l.token_hash = ? AND l.expires_at > ? AND f.status = 'saved'`,
      tokenHash, now,
    ).toArray()[0] ?? null
  }

  /** `unsend` (spec 7.4/7.5): forget the text and the file; returns R2 keys to delete. */
  retract(messageIds: string[]): string[] {
    const ids = JSON.stringify(messageIds)
    this.sql.exec('DELETE FROM line_group_context WHERE message_id IN (SELECT value FROM json_each(?))', ids)
    const files = this.sql.exec<{ id: number; r2_key: string | null }>(
      `SELECT id, r2_key FROM line_files WHERE message_id IN (SELECT value FROM json_each(?)) AND status != 'retracted'`, ids,
    ).toArray()
    this.sql.exec(
      `UPDATE line_files SET status = 'retracted', reason = '上傳者已收回', r2_key = NULL
       WHERE message_id IN (SELECT value FROM json_each(?))`, ids,
    )
    for (const file of files) this.sql.exec('DELETE FROM line_file_links WHERE file_id = ?', file.id)
    return files.flatMap((file) => (file.r2_key ? [file.r2_key] : []))
  }

  /** `messageEdited`: the context keeps the latest text. */
  editContext(messageId: string, text: string) {
    this.sql.exec('UPDATE line_group_context SET text = ? WHERE message_id = ?', text.slice(0, groupContext.maxChars), messageId)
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
