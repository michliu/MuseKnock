// Document text for Muse (spec 7.6, Phase 11): docx / pptx / xlsx / csv to plain text, inside the Worker.
// Office files are ZIP archives of XML; this reads only the parts that carry text. PDF and the old binary
// formats (doc / ppt / xls) are not readable here.

export const readableExtensions = new Set(['docx', 'pptx', 'xlsx', 'csv'])
/** Larger files are not opened: decompressed XML must stay well inside Worker memory. */
export const maxReadableBytes = 20 * 1024 * 1024
const maxPartBytes = 30 * 1024 * 1024
const maxTotalBytes = 60 * 1024 * 1024
export const readChunkChars = 20_000

export class DocTextError extends Error {}

type ZipEntry = { name: string; method: number; compressedSize: number; size: number; offset: number }

function u16(b: Uint8Array, at: number) {
  return b[at]! | (b[at + 1]! << 8)
}
function u32(b: Uint8Array, at: number) {
  return (b[at]! | (b[at + 1]! << 8) | (b[at + 2]! << 16) | (b[at + 3]! << 24)) >>> 0
}

/** The central directory of a ZIP archive (no ZIP64, no encryption: Office files never need either). */
export function zipEntries(bytes: Uint8Array): Map<string, ZipEntry> {
  let end = -1
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 65_535); i--) {
    if (u32(bytes, i) === 0x06054b50) {
      end = i
      break
    }
  }
  if (end < 0) throw new DocTextError('不是有效的 Office 檔案')
  const count = u16(bytes, end + 10)
  let at = u32(bytes, end + 16)
  const names = new TextDecoder()
  const entries = new Map<string, ZipEntry>()
  for (let i = 0; i < count; i++) {
    if (at + 46 > bytes.length || u32(bytes, at) !== 0x02014b50) throw new DocTextError('檔案已損毀')
    const nameLength = u16(bytes, at + 28)
    const entry: ZipEntry = {
      name: names.decode(bytes.subarray(at + 46, at + 46 + nameLength)),
      method: u16(bytes, at + 10),
      compressedSize: u32(bytes, at + 20),
      size: u32(bytes, at + 24),
      offset: u32(bytes, at + 42),
    }
    if (u16(bytes, at + 8) & 1) throw new DocTextError('檔案有密碼保護')
    entries.set(entry.name, entry)
    at += 46 + nameLength + u16(bytes, at + 30) + u16(bytes, at + 32)
  }
  return entries
}

class Archive {
  private used = 0
  constructor(private bytes: Uint8Array, readonly entries: Map<string, ZipEntry>) {}

  async text(name: string): Promise<string | null> {
    const entry = this.entries.get(name)
    if (!entry) return null
    if (entry.size > maxPartBytes || (this.used += entry.size) > maxTotalBytes) throw new DocTextError('檔案內容過大')
    const local = entry.offset
    if (u32(this.bytes, local) !== 0x04034b50) throw new DocTextError('檔案已損毀')
    const start = local + 30 + u16(this.bytes, local + 26) + u16(this.bytes, local + 28)
    const data = this.bytes.subarray(start, start + entry.compressedSize)
    if (entry.method === 0) return new TextDecoder().decode(data)
    if (entry.method !== 8) throw new DocTextError('不支援的壓縮方式')
    const stream = new Blob([data.slice()]).stream().pipeThrough(new DecompressionStream('deflate-raw'))
    return new TextDecoder().decode(await new Response(stream).arrayBuffer())
  }
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
export function decodeXml(text: string) {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_, code: string) => {
    if (code[0] !== '#') return entities[code]!
    const point = code[1] === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
    return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : ''
  })
}

/** Text runs of WordprocessingML / DrawingML, one line per paragraph. */
function paragraphs(xml: string, prefix: 'w' | 'a') {
  const pattern = new RegExp(`<${prefix}:t(?:\\s[^>]*)?>([^<]*)</${prefix}:t>|</${prefix}:p>|<${prefix}:tab\\s*/>|<${prefix}:br\\b[^>]*>`, 'g')
  let out = ''
  for (const match of xml.matchAll(pattern)) {
    if (match[1] !== undefined) out += decodeXml(match[1])
    else if (match[0].startsWith(`</`)) out += '\n'
    else out += match[0].includes(':tab') ? '\t' : '\n'
  }
  return out.replace(/\n{3,}/g, '\n\n').trim()
}

async function docx(archive: Archive) {
  const body = await archive.text('word/document.xml')
  if (body === null) throw new DocTextError('不是有效的 Word 檔案')
  // Table cells end with a tab and rows with a line break; a cell's last paragraph does not add one.
  const tabled = body.replace(/<\/w:p>\s*<\/w:tc>/g, '<w:tab/></w:tc>').replace(/<\/w:tr>/g, '</w:p>')
  return paragraphs(tabled, 'w').replace(/\t+$/gm, '')
}

function numbered(names: Iterable<string>, pattern: RegExp) {
  return [...names].flatMap((name) => {
    const match = pattern.exec(name)
    return match ? [{ name, n: Number(match[1]) }] : []
  }).sort((a, b) => a.n - b.n)
}

async function pptx(archive: Archive) {
  const slides = numbered(archive.entries.keys(), /^ppt\/slides\/slide(\d+)\.xml$/)
  if (!slides.length) throw new DocTextError('不是有效的 PowerPoint 檔案')
  const out: string[] = []
  for (const slide of slides) {
    const text = paragraphs((await archive.text(slide.name)) ?? '', 'a')
    out.push(`--- 第 ${slide.n} 張投影片 ---${text ? '\n' + text : ''}`)
  }
  return out.join('\n\n')
}

function attr(tag: string, name: string) {
  const match = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)
  return match ? decodeXml(match[1]!) : undefined
}

function inlineText(xml: string) {
  let out = ''
  for (const match of xml.matchAll(/<t(?:\s[^>]*)?>([^<]*)<\/t>/g)) out += decodeXml(match[1]!)
  return out
}

function columnIndex(ref: string) {
  let n = 0
  for (const c of /^[A-Z]+/.exec(ref)?.[0] ?? '') n = n * 26 + (c.charCodeAt(0) - 64)
  return n - 1
}

const maxColumns = 100

async function xlsx(archive: Archive) {
  const workbook = await archive.text('xl/workbook.xml')
  if (workbook === null) throw new DocTextError('不是有效的 Excel 檔案')
  const rels = (await archive.text('xl/_rels/workbook.xml.rels')) ?? ''
  const targets = new Map<string, string>()
  for (const [tag] of rels.matchAll(/<Relationship\s[^>]*>/g)) {
    const id = attr(tag, 'Id')
    const target = attr(tag, 'Target')
    if (id && target) targets.set(id, target.startsWith('/') ? target.slice(1) : `xl/${target}`)
  }
  const shared: string[] = []
  for (const match of ((await archive.text('xl/sharedStrings.xml')) ?? '').matchAll(/<si>([\s\S]*?)<\/si>/g)) {
    shared.push(inlineText(match[1]!))
  }
  const out: string[] = []
  for (const [tag] of workbook.matchAll(/<sheet\s[^>]*>/g)) {
    const path = targets.get(attr(tag, 'r:id') ?? '')
    const xml = path ? await archive.text(path) : null
    if (xml === null) continue
    const rows: string[] = []
    for (const row of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = []
      for (const cell of row[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const open = `<c${cell[1]}>`
        const inner = cell[2] ?? ''
        const type = attr(open, 't')
        const raw = /<v>([^<]*)<\/v>/.exec(inner)?.[1]
        const value = type === 's' ? shared[Number(raw)] ?? ''
          : type === 'inlineStr' ? inlineText(inner)
          : type === 'b' ? (raw === '1' ? 'TRUE' : 'FALSE')
          : raw !== undefined ? decodeXml(raw) : ''
        const column = columnIndex(attr(open, 'r') ?? '')
        const at = column >= 0 ? column : cells.length
        if (at >= maxColumns || !value) continue
        while (cells.length < at) cells.push('')
        cells[at] = value.replace(/[\t\r\n]+/g, ' ')
      }
      if (cells.some(Boolean)) rows.push(cells.join('\t'))
    }
    out.push(`--- 工作表「${attr(tag, 'name') ?? ''}」 ---${rows.length ? '\n' + rows.join('\n') : ''}`)
  }
  return out.join('\n\n')
}

/** Plain text of a saved document, or a DocTextError explaining why it cannot be read. */
export async function documentText(fileName: string, bytes: Uint8Array): Promise<string> {
  const extension = fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase()
  if (!readableExtensions.has(extension)) throw new DocTextError('這種檔案類型無法讀取文字（支援 docx、pptx、xlsx、csv）')
  if (bytes.length > maxReadableBytes) throw new DocTextError('檔案超過 20 MB，無法讀取文字')
  if (extension === 'csv') return new TextDecoder().decode(bytes).replace(/^﻿/, '')
  const archive = new Archive(bytes, zipEntries(bytes))
  return extension === 'docx' ? docx(archive) : extension === 'pptx' ? pptx(archive) : xlsx(archive)
}

/** One page of a long text, cut at a line break when possible. */
export function textPage(text: string, offset: number, limit = readChunkChars) {
  const start = Math.min(Math.max(0, offset), text.length)
  let end = Math.min(text.length, start + limit)
  if (end < text.length) {
    const lineBreak = text.lastIndexOf('\n', end)
    if (lineBreak > start + limit / 2) end = lineBreak + 1
  }
  return { text: text.slice(start, end), totalChars: text.length, nextOffset: end < text.length ? end : null }
}
