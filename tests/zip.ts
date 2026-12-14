import { deflateRawSync } from 'node:zlib'

/** A minimal ZIP writer: deflated entries unless `stored` is set. */
export function zip(files: Record<string, string>, options: { stored?: boolean; encrypted?: boolean } = {}) {
  const enc = new TextEncoder()
  const locals: Uint8Array[] = []
  const centrals: Uint8Array[] = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const nameBytes = enc.encode(name)
    const raw = enc.encode(text)
    const data = options.stored ? raw : new Uint8Array(deflateRawSync(raw))
    const method = options.stored ? 0 : 8
    const flags = options.encrypted ? 1 : 0
    const local = new Uint8Array(30 + nameBytes.length + data.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(6, flags, true); lv.setUint16(8, method, true)
    lv.setUint32(18, data.length, true); lv.setUint32(22, raw.length, true); lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30); local.set(data, 30 + nameBytes.length)
    const central = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(central.buffer)
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(8, flags, true); cv.setUint16(10, method, true)
    cv.setUint32(20, data.length, true); cv.setUint32(24, raw.length, true); cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true); central.set(nameBytes, 46)
    locals.push(local); centrals.push(central); offset += local.length
  }
  const centralSize = centrals.reduce((n, c) => n + c.length, 0)
  const end = new Uint8Array(22)
  const ev = new DataView(end.buffer)
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, centrals.length, true); ev.setUint16(10, centrals.length, true)
  ev.setUint32(12, centralSize, true); ev.setUint32(16, offset, true)
  const out = new Uint8Array(offset + centralSize + 22)
  let at = 0
  for (const part of [...locals, ...centrals, end]) { out.set(part, at); at += part.length }
  return out
}

export const sampleDocx = () => zip({
  'word/document.xml': '<w:document><w:body>' +
    '<w:p><w:pPr><w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs></w:pPr><w:r><w:t>季報 &amp; 摘要</w:t></w:r></w:p>' +
    '<w:p><w:r><w:t xml:space="preserve">營收 </w:t></w:r><w:r><w:tab/><w:t>成長&#x31;2%</w:t><w:br/><w:t>下一行</w:t></w:r></w:p>' +
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>項目</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>金額</w:t></w:r></w:p></w:tc></w:tr>' +
    '<w:tr><w:tc><w:p><w:r><w:t>營收</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>1200</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
    '</w:body></w:document>',
})

