// Web chat room tables (spec 16.8), kept apart from the upstream schema and the LINE tables.
import type { Sql } from '../line/state.ts'

export const sessionLifetime = 30 * 24 * 60 * 60 * 1000
export const maxSessions = 5
export const maxRooms = 30
export const maxMessageChars = 8_000
export const pageSize = 100
/** An answer still open after this long was lost with its delivery (the queue keeps events for an hour). */
const staleAfter = 70 * 60 * 1000
export const hubMuse = 'hub'
const defaultRoom = '日常'

export type MessageStatus = 'done' | 'queued' | 'working' | 'incomplete' | 'failed'
export type MessageKind = 'text' | 'answer'
export type AppMessage = {
  id: number
  roomId: number
  author: string
  replyTo: number | null
  kind: MessageKind
  status: MessageStatus
  text: string
  createdAt: number
  updatedAt: number
}
export type AppRoom = { id: number; name: string; defaultMuse: string }

type MessageRow = {
  id: number; room_id: number; author: string; reply_to: number | null; kind: MessageKind
  status: MessageStatus; text: string; created_at: number; updated_at: number
}

const message = (row: MessageRow): AppMessage => ({
  id: row.id, roomId: row.room_id, author: row.author, replyTo: row.reply_to, kind: row.kind,
  status: row.status, text: row.text, createdAt: row.created_at, updatedAt: row.updated_at,
})

/** 1 to 30 characters, no control characters; surrounding space is trimmed. */
export function roomName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const name = value.replace(/\s+/g, ' ').trim()
  return name.length >= 1 && name.length <= 30 && !/[\x00-\x1f\x7f]/.test(name) ? name : null
}

export class AppState {
  constructor(private readonly sql: Sql) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS app_sessions (
        token_hash TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_rooms (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        name         TEXT NOT NULL UNIQUE COLLATE NOCASE,
        default_muse TEXT NOT NULL,
        created_at   INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_messages (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        room_id    INTEGER NOT NULL,
        author     TEXT NOT NULL,
        reply_to   INTEGER,
        kind       TEXT NOT NULL,
        status     TEXT NOT NULL,
        text       TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS app_messages_room ON app_messages (room_id, id);
    `)
  }

  /** Stores a session, dropping expired ones and the oldest beyond the device limit. */
  createSession(tokenHash: string, now: number) {
    this.sql.exec('DELETE FROM app_sessions WHERE expires_at <= ?', now)
    this.sql.exec('INSERT OR REPLACE INTO app_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)',
      tokenHash, now, now + sessionLifetime)
    this.sql.exec(
      `DELETE FROM app_sessions WHERE token_hash NOT IN
       (SELECT token_hash FROM app_sessions ORDER BY created_at DESC, rowid DESC LIMIT ?)`, maxSessions)
  }

  hasSession(tokenHash: string, now: number) {
    return this.sql.exec('SELECT 1 AS found FROM app_sessions WHERE token_hash = ? AND expires_at > ?', tokenHash, now)
      .toArray().length > 0
  }

  deleteSession(tokenHash: string) {
    this.sql.exec('DELETE FROM app_sessions WHERE token_hash = ?', tokenHash)
  }

  /** All rooms, oldest first. The first room is created on first use. */
  rooms(now: number): AppRoom[] {
    const list = () => this.sql
      .exec<{ id: number; name: string; default_muse: string }>('SELECT id, name, default_muse FROM app_rooms ORDER BY id')
      .toArray().map((row) => ({ id: row.id, name: row.name, defaultMuse: row.default_muse }))
    const rooms = list()
    if (rooms.length) return rooms
    this.sql.exec('INSERT INTO app_rooms (name, default_muse, created_at) VALUES (?, ?, ?)', defaultRoom, hubMuse, now)
    return list()
  }

  room(id: number, now: number) {
    return this.rooms(now).find((room) => room.id === id) ?? null
  }

  createRoom(name: string, now: number): AppRoom | 'duplicate' | 'full' {
    const rooms = this.rooms(now)
    if (rooms.length >= maxRooms) return 'full'
    if (rooms.some((room) => room.name.toLowerCase() === name.toLowerCase())) return 'duplicate'
    this.sql.exec('INSERT INTO app_rooms (name, default_muse, created_at) VALUES (?, ?, ?)', name, hubMuse, now)
    return this.rooms(now).find((room) => room.name === name)!
  }

  /** Deletes a room and its messages; the last room stays. */
  deleteRoom(id: number, now: number) {
    const rooms = this.rooms(now)
    if (rooms.length <= 1 || !rooms.some((room) => room.id === id)) return false
    this.sql.exec('DELETE FROM app_messages WHERE room_id = ?', id)
    this.sql.exec('DELETE FROM app_rooms WHERE id = ?', id)
    return true
  }

  /** The newest `pageSize` messages of a room before `before`, oldest first. */
  messages(roomId: number, now: number, before?: number): AppMessage[] {
    this.sql.exec(
      `UPDATE app_messages SET status = 'incomplete', updated_at = ? WHERE status IN ('queued', 'working') AND updated_at < ?`,
      now, now - staleAfter)
    return this.sql.exec<MessageRow>(
      'SELECT * FROM app_messages WHERE room_id = ? AND id < ? ORDER BY id DESC LIMIT ?',
      roomId, before ?? Number.MAX_SAFE_INTEGER, pageSize,
    ).toArray().map(message).reverse()
  }

  message(id: number) {
    const row = this.sql.exec<MessageRow>('SELECT * FROM app_messages WHERE id = ?', id).toArray()[0]
    return row ? message(row) : null
  }

  addMessage(input: Pick<AppMessage, 'roomId' | 'author' | 'replyTo' | 'kind' | 'status' | 'text'>, now: number): AppMessage {
    const row = this.sql.exec<MessageRow>(
      `INSERT INTO app_messages (room_id, author, reply_to, kind, status, text, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      input.roomId, input.author, input.replyTo, input.kind, input.status, input.text, now, now,
    ).toArray()[0]
    return message(row)
  }

  /** Updates a message that still exists; null once the owner deleted it. */
  updateMessage(id: number, change: { status?: MessageStatus; text?: string }, now: number) {
    const current = this.message(id)
    if (!current) return null
    this.sql.exec('UPDATE app_messages SET status = ?, text = ?, updated_at = ? WHERE id = ?',
      change.status ?? current.status, change.text ?? current.text, now, id)
    return this.message(id)
  }

  deleteMessage(id: number) {
    const current = this.message(id)
    if (current) this.sql.exec('DELETE FROM app_messages WHERE id = ?', id)
    return current
  }

  clearRoom(roomId: number) {
    this.sql.exec('DELETE FROM app_messages WHERE room_id = ?', roomId)
  }
}
