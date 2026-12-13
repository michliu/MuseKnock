// 1:1 image relay (spec 7.3): fetched from LINE at delivery time, never stored.
import { lineApi, type LineBindings } from './api.ts'
import type { ChatItem } from './reply.ts'

export const imageLimit = 2 * 1024 * 1024
const imageTypes = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])

export const imageText = '[LINE 1對1] 使用者傳了一張圖片'
export const tooLargeText = '[LINE 1對1] 使用者傳了一張超過 2 MiB 的圖片，未轉交。'
export const unsupportedText = '[LINE 1對1] 使用者傳了一張格式不支援的圖片，未轉交。'
export const unavailableText = '[LINE 1對1] 使用者傳了一張圖片，但無法從 LINE 取得，未轉交。'

export type ImageRelay = { message: string; items?: ChatItem[] }

function base64(bytes: Uint8Array) {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(binary)
}

/** Reads at most `limit` bytes; null when the body is larger. */
async function readLimited(body: ReadableStream<Uint8Array>, limit: number) {
  const reader = body.getReader()
  const parts: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > limit) {
      await reader.cancel().catch(() => {})
      return null
    }
    parts.push(value)
  }
  const out = new Uint8Array(size)
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.byteLength
  }
  return out
}

export async function imageRelay(env: LineBindings, messageId: string): Promise<ImageRelay> {
  let response: Response
  try {
    response = await lineApi(env).content(messageId)
  } catch (error) {
    console.warn('LINE image fetch failed', String(error))
    return { message: unavailableText }
  }
  const mime = (response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase()
  const declared = Number(response.headers.get('Content-Length'))
  if (!imageTypes.has(mime)) {
    await response.body?.cancel().catch(() => {})
    return { message: unsupportedText }
  }
  if (declared > imageLimit || !response.body) {
    await response.body?.cancel().catch(() => {})
    return { message: response.body ? tooLargeText : unavailableText }
  }
  const bytes = await readLimited(response.body, imageLimit)
  if (!bytes) return { message: tooLargeText }
  return { message: imageText, items: [{ type: 'image', mime_type: mime, data_base64: base64(bytes) }] }
}
