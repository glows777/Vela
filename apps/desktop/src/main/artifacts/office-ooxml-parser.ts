/**
 * Pure TypeScript OOXML parsers for `.xlsx`, `.docx`, and `.pptx` archives
 * backed by `zip-archive.ts` (zero npm dependencies).
 */

import { OfficeZipError, type ParsedZipArchive } from './zip-archive.ts'

const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/** Decodes XML predefined and numeric character references safely. */
function decodeXmlEntities(text: string): string {
  if (!text.includes('&')) return text
  return text.replace(
    /&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g,
    (full, entity: string) => {
      if (entity.startsWith('#x') || entity.startsWith('#X')) {
        const cp = Number.parseInt(entity.slice(2), 16)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : full
      }
      if (entity.startsWith('#')) {
        const cp = Number.parseInt(entity.slice(1), 10)
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff
          ? String.fromCodePoint(cp)
          : full
      }
      return XML_ENTITIES[entity] ?? full
    },
  )
}

function readXmlAttr(tagAttrs: string, attrLocalName: string): string | null {
  const re = new RegExp(
    `(?:^|\\s)(?:[A-Za-z0-9_-]+:)?${attrLocalName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
  )
  const m = re.exec(tagAttrs)
  if (!m) return null
  return decodeXmlEntities(m[1] ?? m[2] ?? '')
}

function extractXmlTagTexts(fragment: string, localTag: string): string {
  const withoutRuby = fragment.replace(
    /<(?:[A-Za-z0-9_-]+:)?rPh\b[\s\S]*?<\/(?:[A-Za-z0-9_-]+:)?rPh>/g,
    '',
  )
  const re = new RegExp(
    `<(?:[A-Za-z0-9_-]+:)?${localTag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${localTag}>`,
    'g',
  )
  const out: string[] = []
  let m = re.exec(withoutRuby)
  while (m) {
    out.push(decodeXmlEntities(m[1] ?? ''))
    m = re.exec(withoutRuby)
  }
  return out.join('')
}

function resolveOoxmlTarget(baseDir: string, target: string): string {
  const norm = target.replaceAll('\\', '/')
  if (norm.startsWith('/')) return norm.slice(1)
  const parts = `${baseDir}/${norm}`.split('/')
  const resolved: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') resolved.pop()
    else resolved.push(part)
  }
  return resolved.join('/')
}

// --- XLSX Parser ---

type ParsedXlsxSheet = {
  name: string
  rows: string[][]
  totalRows: number
  totalCols: number
  truncatedRows: boolean
  truncatedCols: boolean
}

export type ParsedXlsxWorkbook = {
  sheets: ParsedXlsxSheet[]
}

const MAX_XLSX_PREVIEW_ROWS = 500
const MAX_XLSX_PREVIEW_COLS = 100

function parseCellRef(ref: string): { col: number; row: number } | null {
  const m = /^([A-Z]+)(\d+)$/.exec(ref.trim().toUpperCase())
  if (!m) return null
  let col = 0
  for (const ch of m[1]!) {
    col = col * 26 + (ch.charCodeAt(0) - 64)
  }
  const row = Number.parseInt(m[2]!, 10)
  if (!Number.isFinite(row) || row < 1 || col < 1) return null
  return { col: col - 1, row: row - 1 }
}

function parseSharedStrings(xml: string | null): string[] {
  if (!xml) return []
  const strings: string[] = []
  const siRe =
    /<(?:[A-Za-z0-9_-]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?si>/g
  let m = siRe.exec(xml)
  while (m) {
    strings.push(extractXmlTagTexts(m[1]!, 't'))
    m = siRe.exec(xml)
  }
  return strings
}

function parseWorksheetXml(
  xml: string,
  sharedStrings: readonly string[],
): Omit<ParsedXlsxSheet, 'name'> {
  const cellMap = new Map<string, string>()
  let maxRow = -1
  let maxCol = -1
  let rowCursor = -1
  const rowRe =
    /<(?:[A-Za-z0-9_-]+:)?row\b([^>]*)>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?row>/g
  let rowMatch = rowRe.exec(xml)
  while (rowMatch) {
    const rAttr = readXmlAttr(rowMatch[1] ?? '', 'r')
    rowCursor = rAttr
      ? Math.max(0, Number.parseInt(rAttr, 10) - 1)
      : rowCursor + 1
    let colCursor = -1
    const cellRe =
      /<(?:[A-Za-z0-9_-]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?c>)/g
    let cellMatch = cellRe.exec(rowMatch[2] ?? '')
    while (cellMatch) {
      const attrs = cellMatch[1] ?? ''
      const body = cellMatch[2] ?? ''
      const refAttr = readXmlAttr(attrs, 'r')
      const parsedRef = refAttr ? parseCellRef(refAttr) : null
      const row = parsedRef ? parsedRef.row : rowCursor
      const col = parsedRef ? parsedRef.col : colCursor + 1
      colCursor = col
      if (row > maxRow) maxRow = row
      if (col > maxCol) maxCol = col

      if (row < MAX_XLSX_PREVIEW_ROWS && col < MAX_XLSX_PREVIEW_COLS && body) {
        const type = readXmlAttr(attrs, 't') ?? ''
        let value = ''
        if (type === 'inlineStr') {
          value = extractXmlTagTexts(body, 't')
        } else {
          const vMatch =
            /<(?:[A-Za-z0-9_-]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?v>/.exec(
              body,
            )
          const rawV = vMatch ? decodeXmlEntities(vMatch[1]!) : ''
          if (type === 's') {
            const idx = Number.parseInt(rawV.trim(), 10)
            value =
              Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length
                ? sharedStrings[idx]!
                : rawV
          } else if (type === 'b') {
            value = rawV.trim() === '1' ? 'TRUE' : 'FALSE'
          } else {
            value = rawV
          }
        }
        if (value !== '') cellMap.set(`${row}:${col}`, value)
      }
      cellMatch = cellRe.exec(rowMatch[2] ?? '')
    }
    rowMatch = rowRe.exec(xml)
  }

  if (maxRow < 0 || maxCol < 0) {
    return {
      rows: [],
      totalRows: 0,
      totalCols: 0,
      truncatedRows: false,
      truncatedCols: false,
    }
  }
  const totalRows = maxRow + 1
  const totalCols = maxCol + 1
  const shownRows = Math.min(totalRows, MAX_XLSX_PREVIEW_ROWS)
  const shownCols = Math.min(totalCols, MAX_XLSX_PREVIEW_COLS)
  const rows: string[][] = Array.from({ length: shownRows }, (_, r) =>
    Array.from({ length: shownCols }, (_, c) => cellMap.get(`${r}:${c}`) ?? ''),
  )
  return {
    rows,
    totalRows,
    totalCols,
    truncatedRows: totalRows > MAX_XLSX_PREVIEW_ROWS,
    truncatedCols: totalCols > MAX_XLSX_PREVIEW_COLS,
  }
}

export function parseXlsxArchive(
  archive: ParsedZipArchive,
): ParsedXlsxWorkbook {
  const wbXml = archive.readEntryText('xl/workbook.xml')
  if (!wbXml) {
    throw new OfficeZipError(
      422,
      'invalid_zip',
      'Missing xl/workbook.xml in spreadsheet archive',
    )
  }
  const relsMap = new Map<string, string>()
  const relsXml = archive.readEntryText('xl/_rels/workbook.xml.rels')
  if (relsXml) {
    const relRe = /<(?:[A-Za-z0-9_-]+:)?Relationship\b([^>]*)\/?>/g
    let m = relRe.exec(relsXml)
    while (m) {
      const id = readXmlAttr(m[1] ?? '', 'Id')
      const target = readXmlAttr(m[1] ?? '', 'Target')
      if (id && target) relsMap.set(id, resolveOoxmlTarget('xl', target))
      m = relRe.exec(relsXml)
    }
  }
  const sharedStrings = parseSharedStrings(
    archive.readEntryText('xl/sharedStrings.xml'),
  )
  const sheets: ParsedXlsxSheet[] = []
  const sheetRe = /<(?:[A-Za-z0-9_-]+:)?sheet\b([^>]*)\/?>/g
  let m = sheetRe.exec(wbXml)
  let sheetIdx = 0
  while (m) {
    sheetIdx++
    const attrs = m[1] ?? ''
    const name = readXmlAttr(attrs, 'name') || `Sheet ${sheetIdx}`
    const relId = readXmlAttr(attrs, 'id')
    const target =
      (relId ? relsMap.get(relId) : undefined) ??
      `xl/worksheets/sheet${sheetIdx}.xml`
    const sheetXml = archive.readEntryText(target)
    const parsed = sheetXml
      ? parseWorksheetXml(sheetXml, sharedStrings)
      : {
          rows: [],
          totalRows: 0,
          totalCols: 0,
          truncatedRows: false,
          truncatedCols: false,
        }
    sheets.push({ name, ...parsed })
    m = sheetRe.exec(wbXml)
  }
  return { sheets }
}

// --- DOCX Parser ---

type ParsedDocxBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string; listItem?: boolean }
  | { kind: 'table'; rows: string[][] }

export type ParsedDocxDocument = {
  blocks: ParsedDocxBlock[]
}

function extractDocxParagraphText(pXml: string): string {
  let out = ''
  const tokenRe =
    /<(?:[A-Za-z0-9_-]+:)?(t|tab|br)\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?\1>)/g
  let m = tokenRe.exec(pXml)
  while (m) {
    const tag = m[1]!
    if (tag === 'tab') out += '\t'
    else if (tag === 'br') out += '\n'
    else out += decodeXmlEntities(m[2] ?? '')
    m = tokenRe.exec(pXml)
  }
  return out
}

function detectDocxHeadingLevel(pXml: string): number | null {
  const styleMatch = /<(?:[A-Za-z0-9_-]+:)?pStyle\b([^>]*)\/?>/.exec(pXml)
  if (!styleMatch) return null
  const val = (readXmlAttr(styleMatch[1] ?? '', 'val') ?? '').trim()
  if (/^title$/i.test(val)) return 1
  if (/^subtitle$/i.test(val)) return 2
  const heading = /^heading\s*([1-6])$/i.exec(val) ?? /^h([1-6])$/i.exec(val)
  return heading ? Number.parseInt(heading[1]!, 10) : null
}

function parseDocxTable(tblXml: string): string[][] {
  const rows: string[][] = []
  const trRe =
    /<(?:[A-Za-z0-9_-]+:)?tr\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?tr>/g
  let tr = trRe.exec(tblXml)
  while (tr) {
    const cells: string[] = []
    const tcRe =
      /<(?:[A-Za-z0-9_-]+:)?tc\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?tc>/g
    let tc = tcRe.exec(tr[1] ?? '')
    while (tc) {
      const paras: string[] = []
      const pRe =
        /<(?:[A-Za-z0-9_-]+:)?p\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?p>/g
      let pm = pRe.exec(tc[1] ?? '')
      while (pm) {
        const text = extractDocxParagraphText(pm[1] ?? '').trim()
        if (text) paras.push(text)
        pm = pRe.exec(tc[1] ?? '')
      }
      cells.push(paras.join('\n'))
      tc = tcRe.exec(tr[1] ?? '')
    }
    if (cells.length > 0) rows.push(cells)
    tr = trRe.exec(tblXml)
  }
  return rows
}

export function parseDocxArchive(
  archive: ParsedZipArchive,
): ParsedDocxDocument {
  const docXml = archive.readEntryText('word/document.xml')
  if (!docXml) {
    throw new OfficeZipError(
      422,
      'invalid_zip',
      'Missing word/document.xml in document archive',
    )
  }
  const bodyMatch =
    /<(?:[A-Za-z0-9_-]+:)?body\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?body>/.exec(
      docXml,
    )
  const body = bodyMatch ? bodyMatch[1]! : docXml
  const blocks: ParsedDocxBlock[] = []
  const topRe =
    /<(?:[A-Za-z0-9_-]+:)?(p|tbl)\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_-]+:)?\1>/g
  let m = topRe.exec(body)
  while (m) {
    if (m[1] === 'tbl') {
      const rows = parseDocxTable(m[2] ?? '')
      if (rows.length > 0) blocks.push({ kind: 'table', rows })
    } else {
      const pXml = m[2] ?? ''
      const text = extractDocxParagraphText(pXml).trim()
      if (text) {
        const level = detectDocxHeadingLevel(pXml)
        if (level !== null) {
          blocks.push({ kind: 'heading', level, text })
        } else {
          const listItem = /<(?:[A-Za-z0-9_-]+:)?numPr\b/.test(pXml)
          blocks.push({
            kind: 'paragraph',
            text,
            ...(listItem ? { listItem: true } : {}),
          })
        }
      }
    }
    m = topRe.exec(body)
  }
  return { blocks }
}

// --- PPTX Parser ---

type ParsedPptxParagraph = {
  text: string
  bullet: boolean
  level: number
  isTitle: boolean
}

type ParsedPptxSlide = {
  index: number
  title: string
  paragraphs: ParsedPptxParagraph[]
  tables: string[][][]
  notes: string
}

export type ParsedPptxDeck = {
  slides: ParsedPptxSlide[]
}

const SLIDE_PATH_RE = /^ppt\/slides\/slide(\d+)\.xml$/i

function parseSlideTable(tblXml: string): string[][] {
  const rows: string[][] = []
  const trRe = /<a:tr\b[^>]*>([\s\S]*?)<\/a:tr>/g
  let tr = trRe.exec(tblXml)
  while (tr) {
    const cells: string[] = []
    const tcRe = /<a:tc\b[^>]*>([\s\S]*?)<\/a:tc>/g
    let tc = tcRe.exec(tr[1] ?? '')
    while (tc) {
      cells.push(extractXmlTagTexts(tc[1] ?? '', 't').trim())
      tc = tcRe.exec(tr[1] ?? '')
    }
    if (cells.length > 0) rows.push(cells)
    tr = trRe.exec(tblXml)
  }
  return rows
}

function parseSlideXml(
  slideXml: string,
  index: number,
  notes: string,
): ParsedPptxSlide {
  const paragraphs: ParsedPptxParagraph[] = []
  let title = ''

  const spRe = /<p:sp\b[^>]*>([\s\S]*?)<\/p:sp>/g
  let sp = spRe.exec(slideXml)
  while (sp) {
    const body = sp[1] ?? ''
    const phMatch = /<p:ph\b([^>]*)\/?>/.exec(body)
    const phType = phMatch ? (readXmlAttr(phMatch[1] ?? '', 'type') ?? '') : ''
    const isTitleShape = phType === 'title' || phType === 'ctrTitle'

    const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g
    let pm = pRe.exec(body)
    while (pm) {
      const pBody = pm[1] ?? ''
      const text = extractXmlTagTexts(pBody, 't').trim()
      if (text) {
        const pPr = /<a:pPr\b([^>]*)\/?>/.exec(pBody)
        const lvl = pPr
          ? Number.parseInt(readXmlAttr(pPr[1] ?? '', 'lvl') ?? '0', 10) || 0
          : 0
        const hasBullet =
          /<a:(?:buChar|buAutoNum)\b/.test(pBody) ||
          (lvl > 0 && !/<a:buNone\b/.test(pBody))
        if (isTitleShape && !title) {
          title = text
        } else {
          paragraphs.push({
            text,
            bullet: !isTitleShape && hasBullet,
            level: Math.max(0, Math.min(4, lvl)),
            isTitle: isTitleShape,
          })
        }
      }
      pm = pRe.exec(body)
    }
    sp = spRe.exec(slideXml)
  }

  const tables: string[][][] = []
  const tblRe = /<a:tbl\b[^>]*>([\s\S]*?)<\/a:tbl>/g
  let tm = tblRe.exec(slideXml)
  while (tm) {
    const parsed = parseSlideTable(tm[1] ?? '')
    if (parsed.length > 0) tables.push(parsed)
    tm = tblRe.exec(slideXml)
  }

  return { index, title, paragraphs, tables, notes }
}

export function parsePptxArchive(archive: ParsedZipArchive): ParsedPptxDeck {
  const slideEntries: Array<{ num: number; path: string }> = []
  for (const entry of archive.entries) {
    if (entry.isDir) continue
    const m = SLIDE_PATH_RE.exec(entry.path)
    if (!m?.[1]) continue
    slideEntries.push({ num: Number.parseInt(m[1], 10), path: entry.path })
  }
  if (slideEntries.length === 0) {
    throw new OfficeZipError(
      422,
      'invalid_zip',
      'No slides found in presentation archive',
    )
  }
  slideEntries.sort((a, b) => a.num - b.num)
  const slides: ParsedPptxSlide[] = slideEntries.map((item, idx) => {
    const xml = archive.readEntryText(item.path) ?? ''
    const notesXml = archive.readEntryText(
      `ppt/notesSlides/notesSlide${item.num}.xml`,
    )
    const notes = notesXml
      ? extractXmlTagTexts(notesXml, 't')
          .replace(new RegExp(`\\b${item.num}$`), '')
          .trim()
      : ''
    return parseSlideXml(xml, idx + 1, notes)
  })
  return { slides }
}
