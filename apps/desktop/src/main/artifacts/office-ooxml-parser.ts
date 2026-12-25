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

const XML_ANY_NS = '(?:[A-Za-z0-9_-]+:)?'
const XML_ATTRS = '(?:"[^"]*"|\'[^\']*\'|[^>"\'/]|/(?!>))*'

/**
 * Builds a regex matching XML elements by local tag name(s), explicitly
 * separating self-closing `<tag .../>` (`match[4] === undefined`) from paired
 * `<tag ...>body</tag>` so empty tags never swallow following sibling elements.
 *
 * Captures: `[1] = nsPrefix`, `[2] = localName`, `[3] = rawAttrs`, `[4] = body | undefined`.
 */
function buildXmlElementRe(
  localTagPattern: string,
  nsPrefix: string = XML_ANY_NS,
  flags = 'g',
): RegExp {
  return new RegExp(
    `<(${nsPrefix})(${localTagPattern})(?=\\s|\\/|>)(${XML_ATTRS})(?:\\/>|>([\\s\\S]*?)<\\/\\1\\2\\s*>)`,
    flags,
  )
}

function buildXmlOpenTagRe(
  localTagPattern: string,
  nsPrefix: string = XML_ANY_NS,
  flags = 'g',
): RegExp {
  return new RegExp(
    `<${nsPrefix}${localTagPattern}(?=\\s|\\/|>)(${XML_ATTRS})\\/?>`,
    flags,
  )
}

function extractXmlTagTexts(fragment: string, localTag: string): string {
  const withoutRuby = fragment.replace(buildXmlElementRe('rPh'), '')
  const re = buildXmlElementRe(localTag)
  const out: string[] = []
  let m = re.exec(withoutRuby)
  while (m) {
    if (m[4] !== undefined) {
      out.push(decodeXmlEntities(m[4]))
    }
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
  const siRe = buildXmlElementRe('si')
  let m = siRe.exec(xml)
  while (m) {
    strings.push(m[4] !== undefined ? extractXmlTagTexts(m[4], 't') : '')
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
  const rowRe = buildXmlElementRe('row')
  const vRe = buildXmlElementRe('v', XML_ANY_NS, '')
  let rowMatch = rowRe.exec(xml)
  while (rowMatch) {
    const rAttr = readXmlAttr(rowMatch[3] ?? '', 'r')
    rowCursor = rAttr
      ? Math.max(0, Number.parseInt(rAttr, 10) - 1)
      : rowCursor + 1
    const rowBody = rowMatch[4]
    if (rowBody) {
      let colCursor = -1
      const cellRe = buildXmlElementRe('c')
      let cellMatch = cellRe.exec(rowBody)
      while (cellMatch) {
        const attrs = cellMatch[3] ?? ''
        const body = cellMatch[4] ?? ''
        const refAttr = readXmlAttr(attrs, 'r')
        const parsedRef = refAttr ? parseCellRef(refAttr) : null
        const row = parsedRef ? parsedRef.row : rowCursor
        const col = parsedRef ? parsedRef.col : colCursor + 1
        colCursor = col
        if (row > maxRow) maxRow = row
        if (col > maxCol) maxCol = col

        if (
          row < MAX_XLSX_PREVIEW_ROWS &&
          col < MAX_XLSX_PREVIEW_COLS &&
          body
        ) {
          const type = readXmlAttr(attrs, 't') ?? ''
          let value = ''
          if (type === 'inlineStr') {
            value = extractXmlTagTexts(body, 't')
          } else {
            const vMatch = vRe.exec(body)
            const rawV =
              vMatch?.[4] !== undefined ? decodeXmlEntities(vMatch[4]) : ''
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
        cellMatch = cellRe.exec(rowBody)
      }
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
    const relRe = buildXmlOpenTagRe('Relationship')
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
  const sheetRe = buildXmlOpenTagRe('sheet')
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
  const tokenRe = buildXmlElementRe('t|tab|br')
  let m = tokenRe.exec(pXml)
  while (m) {
    const tag = m[2]!
    if (tag === 'tab') out += '\t'
    else if (tag === 'br') out += '\n'
    else if (m[4] !== undefined) out += decodeXmlEntities(m[4])
    m = tokenRe.exec(pXml)
  }
  return out
}

function detectDocxHeadingLevel(pXml: string): number | null {
  const styleMatch = buildXmlOpenTagRe('pStyle', XML_ANY_NS, '').exec(pXml)
  if (!styleMatch) return null
  const val = (readXmlAttr(styleMatch[1] ?? '', 'val') ?? '').trim()
  if (/^title$/i.test(val)) return 1
  if (/^subtitle$/i.test(val)) return 2
  const heading = /^heading\s*([1-6])$/i.exec(val) ?? /^h([1-6])$/i.exec(val)
  return heading ? Number.parseInt(heading[1]!, 10) : null
}

function parseDocxTable(tblXml: string): string[][] {
  const rows: string[][] = []
  const trRe = buildXmlElementRe('tr')
  let tr = trRe.exec(tblXml)
  while (tr) {
    const trBody = tr[4]
    if (trBody !== undefined) {
      const cells: string[] = []
      const tcRe = buildXmlElementRe('tc')
      let tc = tcRe.exec(trBody)
      while (tc) {
        const tcBody = tc[4]
        if (tcBody === undefined) {
          cells.push('')
        } else {
          const paras: string[] = []
          const pRe = buildXmlElementRe('p')
          let pm = pRe.exec(tcBody)
          while (pm) {
            if (pm[4] !== undefined) {
              const text = extractDocxParagraphText(pm[4]).trim()
              if (text) paras.push(text)
            }
            pm = pRe.exec(tcBody)
          }
          cells.push(paras.join('\n'))
        }
        tc = tcRe.exec(trBody)
      }
      if (cells.length > 0) rows.push(cells)
    }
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
  const bodyMatch = buildXmlElementRe('body', XML_ANY_NS, '').exec(docXml)
  const body = bodyMatch ? (bodyMatch[4] ?? '') : docXml
  const blocks: ParsedDocxBlock[] = []
  const topRe = buildXmlElementRe('p|tbl')
  let m = topRe.exec(body)
  while (m) {
    const inner = m[4]
    if (inner !== undefined) {
      if (m[2] === 'tbl') {
        const rows = parseDocxTable(inner)
        if (rows.length > 0) blocks.push({ kind: 'table', rows })
      } else {
        const text = extractDocxParagraphText(inner).trim()
        if (text) {
          const level = detectDocxHeadingLevel(inner)
          if (level !== null) {
            blocks.push({ kind: 'heading', level, text })
          } else {
            const listItem = /<(?:[A-Za-z0-9_-]+:)?numPr\b/.test(inner)
            blocks.push({
              kind: 'paragraph',
              text,
              ...(listItem ? { listItem: true } : {}),
            })
          }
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
  const trRe = buildXmlElementRe('tr', 'a:')
  let tr = trRe.exec(tblXml)
  while (tr) {
    const trBody = tr[4]
    if (trBody !== undefined) {
      const cells: string[] = []
      const tcRe = buildXmlElementRe('tc', 'a:')
      let tc = tcRe.exec(trBody)
      while (tc) {
        cells.push(
          tc[4] !== undefined ? extractXmlTagTexts(tc[4], 't').trim() : '',
        )
        tc = tcRe.exec(trBody)
      }
      if (cells.length > 0) rows.push(cells)
    }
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

  const spRe = buildXmlElementRe('sp', 'p:')
  const phRe = buildXmlOpenTagRe('ph', 'p:', '')
  const pPrRe = buildXmlOpenTagRe('pPr', 'a:', '')
  let sp = spRe.exec(slideXml)
  while (sp) {
    const body = sp[4]
    if (body !== undefined) {
      const phMatch = phRe.exec(body)
      const phType = phMatch
        ? (readXmlAttr(phMatch[1] ?? '', 'type') ?? '')
        : ''
      const isTitleShape = phType === 'title' || phType === 'ctrTitle'

      const pRe = buildXmlElementRe('p', 'a:')
      let pm = pRe.exec(body)
      while (pm) {
        const pBody = pm[4]
        if (pBody !== undefined) {
          const text = extractXmlTagTexts(pBody, 't').trim()
          if (text) {
            const pPr = pPrRe.exec(pBody)
            const lvl = pPr
              ? Number.parseInt(readXmlAttr(pPr[1] ?? '', 'lvl') ?? '0', 10) ||
                0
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
        }
        pm = pRe.exec(body)
      }
    }
    sp = spRe.exec(slideXml)
  }

  const tables: string[][][] = []
  const tblRe = buildXmlElementRe('tbl', 'a:')
  let tm = tblRe.exec(slideXml)
  while (tm) {
    if (tm[4] !== undefined) {
      const parsed = parseSlideTable(tm[4])
      if (parsed.length > 0) tables.push(parsed)
    }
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
