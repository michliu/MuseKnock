import assert from 'node:assert/strict'
import { test } from 'node:test'
import { documentText, DocTextError, textPage } from '../src/line/doctext.ts'
import { sampleDocx, zip } from './zip.ts'


test('docx: paragraphs, runs, tabs, breaks, entities and tables', async () => {
  assert.equal(await documentText('季報.DOCX', sampleDocx()), '季報 & 摘要\n營收 \t成長12%\n下一行\n項目\t金額\n營收\t1200')
})

test('pptx: slides in numeric order, DrawingML breaks', async () => {
  const slide = (text: string) => `<p:sld><a:p><a:r><a:t>${text}</a:t></a:r><a:br><a:rPr/></a:br><a:r><a:t>續</a:t></a:r></a:p></p:sld>`
  const bytes = zip({ 'ppt/slides/slide10.xml': slide('十'), 'ppt/slides/slide2.xml': slide('二'), 'ppt/slides/slide1.xml': '<p:sld/>' }, { stored: true })
  assert.equal(await documentText('a.pptx', bytes), '--- 第 1 張投影片 ---\n\n--- 第 2 張投影片 ---\n二\n續\n\n--- 第 10 張投影片 ---\n十\n續')
})

test('xlsx: sheets by name, shared and inline strings, booleans, column gaps', async () => {
  const bytes = zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="營收 &amp; 成本" sheetId="1" r:id="rId1"/><sheet name="空" sheetId="2" r:id="rId2"/></sheets></workbook>',
    'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="x" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="x" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
    'xl/sharedStrings.xml': '<sst><si><t>季度</t></si><si><r><t>營</t></r><r><t>收</t></r></si></sst>',
    'xl/worksheets/sheet1.xml': '<worksheet><sheetData>' +
      '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>Q1</t></is></c><c r="B2" t="b"><v>1</v></c><c r="C2"><v>1200.5</v></c><c r="D2"/></row>' +
      '</sheetData></worksheet>',
    'xl/worksheets/sheet2.xml': '<worksheet><sheetData/></worksheet>',
  })
  assert.equal(await documentText('a.xlsx', bytes), '--- 工作表「營收 & 成本」 ---\n季度\t\t營收\nQ1\tTRUE\t1200.5\n\n--- 工作表「空」 ---')
})

test('csv is UTF-8 text; unsupported, broken, encrypted and oversized files explain why', async () => {
  assert.equal(await documentText('a.csv', new TextEncoder().encode('﻿a,b\n1,2')), 'a,b\n1,2')
  const reason = async (name: string, bytes: Uint8Array) => {
    const error = await documentText(name, bytes).then(() => null, (e) => e)
    assert.ok(error instanceof DocTextError, String(error))
    return error.message
  }
  assert.match(await reason('a.pdf', new Uint8Array(10)), /無法讀取文字/)
  assert.match(await reason('a.doc', new Uint8Array(10)), /無法讀取文字/)
  assert.equal(await reason('a.docx', new TextEncoder().encode('not a zip')), '不是有效的 Office 檔案')
  assert.equal(await reason('a.docx', zip({ 'other.xml': '' })), '不是有效的 Word 檔案')
  assert.equal(await reason('a.docx', zip({ 'word/document.xml': '' }, { encrypted: true })), '檔案有密碼保護')
  assert.match(await reason('a.csv', new Uint8Array(20 * 1024 * 1024 + 1)), /超過 20 MB/)
})

test('long text pages at line breaks', () => {
  const text = 'a'.repeat(60) + '\n' + 'b'.repeat(60)
  const first = textPage(text, 0, 100)
  assert.equal(first.text, 'a'.repeat(60) + '\n')
  assert.equal(first.nextOffset, 61)
  const second = textPage(text, first.nextOffset!, 100)
  assert.equal(second.text, 'b'.repeat(60))
  assert.equal(second.nextOffset, null)
  assert.equal(second.totalChars, 121)
})
