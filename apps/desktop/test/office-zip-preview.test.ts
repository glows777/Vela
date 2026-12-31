import { afterEach, describe, expect, mock, test } from 'bun:test'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { createLocalExecutionEnv } from '../../../packages/vela/src/driver/execution/local.ts'
import { buildArtifactCsp } from '../src/main/artifacts/csp.ts'
import { sanitizeSaveFilename } from '../src/main/artifacts/dispatch.ts'
import { createArtifactRequestHandler } from '../src/main/artifacts/handler.ts'
import {
  OFFICE_ZIP_MAX_COMPRESSED_BYTES,
  OfficeZipError,
  openZipArchive,
  parseDocxArchive,
  parsePptxArchive,
  parseXlsxArchive,
  renderOfficeOrZipPreviewHtml,
} from '../src/main/artifacts/office-zip-preview.ts'
import { createArtifactRegistry } from '../src/main/artifacts/registry.ts'
import { normalizeZipEntryPath } from '../src/main/artifacts/zip-archive.ts'
import { discoverSessionArtifacts } from '../src/renderer/artifacts/artifact-discovery.ts'
import {
  detectFilesPreviewKind,
  detectPreviewableKind,
  getArtifactMimeType,
} from '../src/shared/artifacts.ts'
import { makeLocalWorkspaceResolverDeps } from './support/fixtures.ts'

mock.module('@glows777/vela/internal/driver/execution/local', () => ({
  createLocalExecutionEnv,
}))

const { createArtifactWorkspaceProxy } = await import(
  '../src/main/artifacts/workspace-proxy.ts'
)

type ZipEntrySpec = {
  name: string
  data?: Uint8Array | string
  method?: 0 | 8
  spoofUncompressedSize?: number
}

/** Pure in-memory ZIP writer using built-in `node:zlib` (`deflateRawSync`) for deterministic tests. */
function buildZipBuffer(entries: readonly ZipEntrySpec[]): Uint8Array {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const spec of entries) {
    const nameBuf = Buffer.from(spec.name, 'utf8')
    const rawBuf =
      spec.data === undefined
        ? Buffer.alloc(0)
        : typeof spec.data === 'string'
          ? Buffer.from(spec.data, 'utf8')
          : Buffer.from(spec.data)
    const method = spec.method ?? (rawBuf.byteLength > 0 ? 8 : 0)
    const compressed = method === 8 ? deflateRawSync(rawBuf) : rawBuf
    const declaredUncompressed = spec.spoofUncompressedSize ?? rawBuf.byteLength

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(compressed.byteLength, 18)
    local.writeUInt32LE(declaredUncompressed, 22)
    local.writeUInt16LE(nameBuf.byteLength, 26)
    localParts.push(local, nameBuf, compressed)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x0800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(compressed.byteLength, 20)
    central.writeUInt32LE(declaredUncompressed, 24)
    central.writeUInt16LE(nameBuf.byteLength, 28)
    central.writeUInt32LE(offset, 42)
    centralParts.push(central, nameBuf)

    offset += local.byteLength + nameBuf.byteLength + compressed.byteLength
  }

  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.byteLength, 12)
  eocd.writeUInt32LE(offset, 16)

  const combined = Buffer.concat([...localParts, cdBuf, eocd])
  return new Uint8Array(
    combined.buffer,
    combined.byteOffset,
    combined.byteLength,
  )
}

function makeSampleXlsx(): Uint8Array {
  return buildZipBuffer([
    {
      name: 'xl/workbook.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="Revenue" sheetId="1" r:id="rId1"/>
    <sheet name="Notes &amp; KPIs" sheetId="2" r:id="rId2"/>
  </sheets>
</workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Target="worksheets/sheet2.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/sharedStrings.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si><t>Quarter</t></si>
  <si><t>ARR &lt;USD&gt;</t></si>
  <si><t>Q4 &lt;script&gt;alert(1)&lt;/script&gt;</t></si>
</sst>`,
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1">
      <c r="A1" t="s"><v>0</v></c>
      <c r="B1" t="s"><v>1</v></c>
      <c r="C1" t="inlineStr"><is><t>Active</t></is></c>
    </row>
    <row r="2">
      <c r="A2" t="s"><v>2</v></c>
      <c r="B2"><v>420000</v></c>
      <c r="C2" t="b"><v>1</v></c>
    </row>
  </sheetData>
</worksheet>`,
    },
    {
      name: 'xl/worksheets/sheet2.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t>Retention</t></is></c><c r="B1"><v>98.5</v></c></row>
  </sheetData>
</worksheet>`,
    },
  ])
}

function makeSampleDocx(): Uint8Array {
  return buildZipBuffer([
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Architecture Brief</w:t></w:r></w:p>
    <w:p><w:r><w:t>Zero external deps &amp; offline safe &lt;img src=x onerror=alert(1)&gt;.</w:t></w:r></w:p>
    <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>Bullet item one</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>Module</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Status</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>ZIP Reader</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Ready</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`,
    },
  ])
}

function makeSamplePptx(): Uint8Array {
  return buildZipBuffer([
    {
      name: 'ppt/slides/slide1.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Vela Wave A Launch</a:t></a:r></a:p></p:txBody></p:sp>
    <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:t>Offline OOXML preview</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`,
    },
    {
      name: 'ppt/notesSlides/notesSlide1.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Emphasize zero CDN dependencies.</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld>
</p:notes>`,
    },
    {
      name: 'ppt/slides/slide2.xml',
      data: `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Benchmarks</a:t></a:r></a:p></p:txBody></p:sp>
    <a:tbl><a:tr><a:tc><a:t>Metric</a:t></a:tc><a:tc><a:t>Value</a:t></a:tc></a:tr><a:tr><a:tc><a:t>Deps</a:t></a:tc><a:tc><a:t>0</a:t></a:tc></a:tr></a:tbl>
  </p:spTree></p:cSld>
</p:sld>`,
    },
  ])
}

function makeSampleZip(): Uint8Array {
  return buildZipBuffer([
    { name: 'bundle/', method: 0 },
    { name: 'bundle/README.md', data: '# Release Notes\nAll checks green.' },
    {
      name: 'bundle/src/index.ts',
      data: 'export const ok = "<script>x</script>"\n',
    },
    { name: 'bundle/logo.bin', data: new Uint8Array([0, 1, 2, 3, 4]) },
  ])
}

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('built-in node:zlib Office & ZIP parsers and HTML preview renderer', () => {
  test('parses and renders real .xlsx, .docx, .pptx, and .zip buffers with XSS escaping', () => {
    const xlsxBytes = makeSampleXlsx()
    const wb = parseXlsxArchive(openZipArchive(xlsxBytes))
    expect(wb.sheets).toHaveLength(2)
    expect(wb.sheets[0]!.name).toBe('Revenue')
    expect(wb.sheets[0]!.rows).toEqual([
      ['Quarter', 'ARR <USD>', 'Active'],
      ['Q4 <script>alert(1)</script>', '420000', 'TRUE'],
    ])
    const xlsxHtml = renderOfficeOrZipPreviewHtml(
      xlsxBytes,
      'reports/q4.xlsx',
      'q4.xlsx',
    )
    expect(xlsxHtml).toContain('data-sheet-tab="0"')
    expect(xlsxHtml).toContain('Notes &amp; KPIs')
    expect(xlsxHtml).toContain('Q4 &lt;script&gt;alert(1)&lt;/script&gt;')
    expect(xlsxHtml).not.toContain('<script>alert(1)</script>')

    const docxBytes = makeSampleDocx()
    const doc = parseDocxArchive(openZipArchive(docxBytes))
    expect(doc.blocks).toHaveLength(4)
    expect(doc.blocks[0]).toEqual({
      kind: 'heading',
      level: 1,
      text: 'Architecture Brief',
    })
    const docxHtml = renderOfficeOrZipPreviewHtml(
      docxBytes,
      'docs/brief.docx',
      'brief.docx',
    )
    expect(docxHtml).toContain('<h1>Architecture Brief</h1>')
    expect(docxHtml).toContain('<li>Bullet item one</li>')
    expect(docxHtml).toContain('<td>ZIP Reader</td>')
    expect(docxHtml).not.toContain('<img src=x')

    const pptxBytes = makeSamplePptx()
    const deck = parsePptxArchive(openZipArchive(pptxBytes))
    expect(deck.slides).toHaveLength(2)
    expect(deck.slides[0]!.title).toBe('Vela Wave A Launch')
    expect(deck.slides[0]!.notes).toContain('Emphasize zero CDN dependencies.')
    const pptxHtml = renderOfficeOrZipPreviewHtml(
      pptxBytes,
      'decks/launch.pptx',
      'launch.pptx',
    )
    expect(pptxHtml).toContain('Slide 1')
    expect(pptxHtml).toContain('Offline OOXML preview')
    expect(pptxHtml).toContain('Speaker notes')
    expect(pptxHtml).toContain('Benchmarks')

    const zipBytes = makeSampleZip()
    const zipHtml = renderOfficeOrZipPreviewHtml(
      zipBytes,
      'exports/release.zip',
      'release.zip',
    )
    expect(zipHtml).toContain('bundle/README.md')
    expect(zipHtml).toContain('bundle/src/index.ts')
    expect(zipHtml).toContain('bundle/logo.bin')
    expect(zipHtml).toContain('All checks green.')
    expect(zipHtml).toContain('\\u003cscript\\u003ex\\u003c/script\\u003e')
    expect(zipHtml).not.toContain('<script>x</script>')
  })

  test('enforces zip-bomb, entry-limit, size-limit, ratio, and path-traversal defenses', () => {
    for (const badPath of [
      '../etc/passwd',
      'a/../../secret.txt',
      '/etc/passwd',
      'C:\\Windows\\system32\\cmd.exe',
      'foo\0bar.txt',
      '',
    ]) {
      expect(() => normalizeZipEntryPath(badPath)).toThrow(OfficeZipError)
    }

    const traversalZip = buildZipBuffer([
      { name: '../escape.txt', data: 'nope' },
    ])
    expect(() => openZipArchive(traversalZip)).toThrow(/path traversal/i)

    // Entry count limit (> 2000)
    const manyEntries: ZipEntrySpec[] = Array.from(
      { length: 2001 },
      (_, i) => ({
        name: `f${i}.txt`,
        data: 'x',
        method: 0,
      }),
    )
    const tooManyZip = buildZipBuffer(manyEntries)
    expect(() => openZipArchive(tooManyZip)).toThrow(/2000-entry limit/i)

    // Compression ratio zip bomb (> 100x over 64 KiB of zeros)
    const zeroBomb = Buffer.alloc(512 * 1024, 0)
    const ratioBombZip = buildZipBuffer([
      { name: 'bomb.txt', data: zeroBomb, method: 8 },
    ])
    expect(() => openZipArchive(ratioBombZip)).toThrow(/compression ratio/i)

    // Spoofed tiny header inflating past maxDecompressedBytes (native maxOutputLength guard)
    const spoofedPayload = Buffer.alloc(128 * 1024, 0x41)
    const spoofedZip = buildZipBuffer([
      {
        name: 'spoof.txt',
        data: spoofedPayload,
        method: 8,
        spoofUncompressedSize: 100,
      },
    ])
    const archive = openZipArchive(spoofedZip, {
      maxDecompressedBytes: 32 * 1024,
    })
    expect(() => archive.readEntry('spoof.txt')).toThrow(/memory budget/i)

    // Compressed input cap (> maxCompressedBytes)
    expect(() =>
      openZipArchive(new Uint8Array(1024), { maxCompressedBytes: 512 }),
    ).toThrow(/maximum compressed size/i)
    expect(OFFICE_ZIP_MAX_COMPRESSED_BYTES).toBe(25 * 1024 * 1024)
  })

  test('rejects spoofed-header .zip bombs in renderOfficeOrZipPreviewHtml and handler (never swallows into 200 OK)', async () => {
    // Spoofed-header ratio bomb: declares 100 bytes, inflates to 120 KiB of zeros (~870x ratio)
    const spoofedRatioZip = buildZipBuffer([
      {
        name: 'bomb.txt',
        data: Buffer.alloc(120 * 1024, 0),
        method: 8,
        spoofUncompressedSize: 100,
      },
    ])
    let ratioErr: unknown
    try {
      renderOfficeOrZipPreviewHtml(spoofedRatioZip, 'bomb.zip', 'bomb.zip')
    } catch (error) {
      ratioErr = error
    }
    expect(ratioErr).toBeInstanceOf(OfficeZipError)
    expect((ratioErr as OfficeZipError).code).toBe('zip_bomb')
    expect((ratioErr as OfficeZipError).status).toBe(422)

    // Spoofed-header entry exceeding MAX_ZIP_TEXT_ENTRY_BYTES (128 KiB -> native maxOutputLength -> 413 zip_bomb)
    const spoofedOversizeZip = buildZipBuffer([
      {
        name: 'huge.txt',
        data: Buffer.alloc(200 * 1024, 0x41),
        method: 8,
        spoofUncompressedSize: 100,
      },
    ])
    let oversizeErr: unknown
    try {
      renderOfficeOrZipPreviewHtml(spoofedOversizeZip, 'huge.zip', 'huge.zip')
    } catch (error) {
      oversizeErr = error
    }
    expect(oversizeErr).toBeInstanceOf(OfficeZipError)
    expect((oversizeErr as OfficeZipError).code).toBe('zip_bomb')
    expect((oversizeErr as OfficeZipError).status).toBe(413)

    // End-to-end handler check: spoofed .zip bomb must return 422/413 with strict CSP, never 200 OK
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vela-zip-bomb-')))
    tempDirs.push(dir)
    writeFileSync(join(dir, 'spoofed-bomb.zip'), spoofedRatioZip)
    writeFileSync(join(dir, 'oversize-bomb.zip'), spoofedOversizeZip)

    const registry = createArtifactRegistry()
    const proxy = createArtifactWorkspaceProxy(
      makeLocalWorkspaceResolverDeps(dir, 's-bomb'),
    )
    const handler = createArtifactRequestHandler(registry, proxy)
    const target = { kind: 'herdr' as const, address: 's-bomb' }

    const ratioHandle = registry.register({
      scope: 'session:s-bomb',
      source: { kind: 'workspace', target, path: 'spoofed-bomb.zip' },
    })
    const ratioRes = await handler({ method: 'GET', url: ratioHandle.url })
    expect(ratioRes.status).toBe(422)
    expect(ratioRes.headers.get('content-security-policy')).toBe(
      buildArtifactCsp({ allowNetwork: false }),
    )

    const oversizeHandle = registry.register({
      scope: 'session:s-bomb',
      source: { kind: 'workspace', target, path: 'oversize-bomb.zip' },
    })
    const oversizeRes = await handler({
      method: 'GET',
      url: oversizeHandle.url,
    })
    expect(oversizeRes.status).toBe(413)
    expect(oversizeRes.headers.get('content-security-policy')).toBe(
      buildArtifactCsp({ allowNetwork: false }),
    )
  })

  test('classifies exhausted zero remaining budget (allowedMax === 0) as 413 zip_bomb instead of 400 invalid_zip', () => {
    // Entry 1 uses low-ratio data that consumes the exact 32 KiB budget via spoofed header;
    // Entry 2 then hits remainingBudget === 0 (allowedMax === 0) before inflateRawSync.
    const exactBudgetPayload = Uint8Array.from(
      { length: 32 * 1024 },
      (_, i) => (i * 31 + (i >> 5)) & 0xff,
    )
    const twoEntryZip = buildZipBuffer([
      {
        name: 'first.bin',
        data: exactBudgetPayload,
        method: 8,
        spoofUncompressedSize: 100,
      },
      {
        name: 'second.txt',
        data: 'overflow after exact budget',
        method: 8,
      },
      {
        name: 'third-store.txt',
        data: 'store overflow',
        method: 0,
      },
    ])
    const archive = openZipArchive(twoEntryZip, {
      maxDecompressedBytes: 32 * 1024,
    })
    const first = archive.readEntry('first.bin')
    expect(first?.byteLength).toBe(32 * 1024)

    let deflateErr: unknown
    try {
      archive.readEntry('second.txt')
    } catch (error) {
      deflateErr = error
    }
    expect(deflateErr).toBeInstanceOf(OfficeZipError)
    expect((deflateErr as OfficeZipError).status).toBe(413)
    expect((deflateErr as OfficeZipError).code).toBe('zip_bomb')

    let storeErr: unknown
    try {
      archive.readEntry('third-store.txt')
    } catch (error) {
      storeErr = error
    }
    expect(storeErr).toBeInstanceOf(OfficeZipError)
    expect((storeErr as OfficeZipError).status).toBe(413)
    expect((storeErr as OfficeZipError).code).toBe('zip_bomb')
  })

  test('handles self-closing OOXML tags across DOCX tables, XLSX rows/strings, and PPTX text runs without corruption', () => {
    // 1. DOCX: blank self-closing <w:p/> and <w:p w14:paraId="..."/> immediately before <w:tbl>,
    // plus self-closing <w:p/>, <w:tc/>, and <w:t xml:space="preserve"/> inside table cells.
    const docxWithSelfClosing = buildZipBuffer([
      {
        name: 'word/document.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml">
  <w:body>
    <w:p><w:r><w:t>Summary</w:t></w:r></w:p>
    <w:p/>
    <w:p w14:paraId="00A1B2C3" w:rsidR="00123456"/>
    <w:tbl>
      <w:tr>
        <w:tc><w:p/><w:p><w:r><w:t>Metric</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t xml:space="preserve"/></w:r><w:r><w:t>Value</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc/>
        <w:tc><w:p><w:r><w:t>99.9%</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`,
      },
    ])
    const doc = parseDocxArchive(openZipArchive(docxWithSelfClosing))
    expect(doc.blocks).toEqual([
      { kind: 'paragraph', text: 'Summary' },
      {
        kind: 'table',
        rows: [
          ['Metric', 'Value'],
          ['', '99.9%'],
        ],
      },
    ])

    // 2. XLSX: self-closing empty <row r="2"/> before <row> without explicit cell `r` attrs,
    // plus self-closing <si/> and <t xml:space="preserve"/> in shared strings / inlineStr.
    const xlsxWithSelfClosing = buildZipBuffer([
      {
        name: 'xl/workbook.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets><sheet name="SelfClose" sheetId="1" r:id="rId1"/></sheets>
</workbook>`,
      },
      {
        name: 'xl/sharedStrings.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <si/>
  <si><r><t xml:space="preserve"/></r><r><t>Row Three Label</t></r></si>
</sst>`,
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetData>
    <row r="1"><c r="A1" t="inlineStr"><is><t xml:space="preserve"/><t>Header</t></is></c></row>
    <row r="2"/>
    <row><c t="s"><v>1</v></c><c><v>42</v></c></row>
  </sheetData>
</worksheet>`,
      },
    ])
    const wb = parseXlsxArchive(openZipArchive(xlsxWithSelfClosing))
    expect(wb.sheets).toHaveLength(1)
    expect(wb.sheets[0]!.rows).toEqual([
      ['Header', ''],
      ['', ''],
      ['Row Three Label', '42'],
    ])

    // 3. PPTX: self-closing <a:t xml:space="preserve"/> and <a:p/> must never leak raw XML markup.
    const pptxWithSelfClosing = buildZipBuffer([
      {
        name: 'ppt/slides/slide1.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?>
<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
  <p:cSld><p:spTree>
    <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t xml:space="preserve"/></a:r><a:r><a:t>Real Slide Title</a:t></a:r></a:p></p:txBody></p:sp>
    <p:sp><p:nvSpPr><p:nvPr/></p:nvSpPr><p:txBody><a:p/><a:p><a:pPr lvl="0"><a:buChar char="•"/></a:pPr><a:r><a:t xml:space="preserve"/></a:r><a:r><a:t>Clean Bullet</a:t></a:r></a:p></p:txBody></p:sp>
  </p:spTree></p:cSld>
</p:sld>`,
      },
    ])
    const deck = parsePptxArchive(openZipArchive(pptxWithSelfClosing))
    expect(deck.slides).toHaveLength(1)
    expect(deck.slides[0]!.title).toBe('Real Slide Title')
    expect(deck.slides[0]!.paragraphs).toEqual([
      { text: 'Clean Bullet', bullet: true, level: 0, isTitle: false },
    ])
    const pptxHtml = renderOfficeOrZipPreviewHtml(
      pptxWithSelfClosing,
      'deck.pptx',
      'deck.pptx',
    )
    expect(pptxHtml).toContain('Real Slide Title')
    expect(pptxHtml).toContain('Clean Bullet')
    expect(pptxHtml).not.toContain('&lt;/a:r&gt;')
    expect(pptxHtml).not.toContain('&lt;a:t')
  })

  test('serves Office & ZIP workspace previews through vela-artifact:// with strict CSP and theme bridge', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vela-office-zip-')))
    tempDirs.push(dir)
    writeFileSync(join(dir, 'report.xlsx'), makeSampleXlsx())
    writeFileSync(join(dir, 'brief.docx'), makeSampleDocx())
    writeFileSync(join(dir, 'deck.pptx'), makeSamplePptx())
    writeFileSync(join(dir, 'bundle.zip'), makeSampleZip())
    writeFileSync(
      join(dir, 'evil.zip'),
      buildZipBuffer([{ name: '../pwn.txt', data: 'bad' }]),
    )

    const registry = createArtifactRegistry()
    const proxy = createArtifactWorkspaceProxy(
      makeLocalWorkspaceResolverDeps(dir, 'local-1'),
    )
    const handler = createArtifactRequestHandler(registry, proxy)
    const target = { kind: 'herdr' as const, address: 'local-1' }

    for (const [file, expectedText] of [
      ['report.xlsx', 'Revenue'],
      ['brief.docx', 'Architecture Brief'],
      ['deck.pptx', 'Vela Wave A Launch'],
      ['bundle.zip', 'bundle/README.md'],
    ] as const) {
      const handle = registry.register({
        scope: 'session:s1',
        source: { kind: 'workspace', target, path: file },
      })
      const res = await handler({ method: 'GET', url: handle.url })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toBe('text/html; charset=utf-8')
      expect(res.headers.get('content-security-policy')).toBe(
        buildArtifactCsp({ allowNetwork: false }),
      )
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      const html = await res.text()
      expect(html).toContain('data-vela-artifact-bridge="1"')
      expect(html).toContain(expectedText)
    }

    const evilHandle = registry.register({
      scope: 'session:s1',
      source: { kind: 'workspace', target, path: 'evil.zip' },
    })
    const evilRes = await handler({ method: 'GET', url: evilHandle.url })
    expect(evilRes.status).toBe(400)
    expect(evilRes.headers.get('content-security-policy')).toBe(
      buildArtifactCsp({ allowNetwork: false }),
    )
    expect(await evilRes.text()).toMatch(/path traversal/i)
  })

  test('registers kind detection, workspace discovery, and safe save extensions for Office & ZIP', () => {
    expect(detectPreviewableKind('q4.xlsx')).toBe('spreadsheet')
    expect(detectPreviewableKind('brief.docx')).toBe('document')
    expect(detectPreviewableKind('slides.pptx')).toBe('presentation')
    expect(detectPreviewableKind('export.zip')).toBe('archive')

    expect(detectFilesPreviewKind('q4.xlsx')).toBe('spreadsheet')
    expect(detectFilesPreviewKind('brief.docx')).toBe('document')
    expect(detectFilesPreviewKind('slides.pptx')).toBe('presentation')
    expect(detectFilesPreviewKind('export.zip')).toBe('archive')

    expect(
      sanitizeSaveFilename('q4.xlsx', getArtifactMimeType('q4.xlsx')),
    ).toBe('q4.xlsx')
    expect(
      sanitizeSaveFilename('bundle.zip', getArtifactMimeType('bundle.zip')),
    ).toBe('bundle.zip')

    const discovered = discoverSessionArtifacts(
      [
        {
          id: 'm1',
          sessionId: 's1',
          role: 'assistant',
          text: 'Created outputs.',
          createdAt: '2026-12-25T00:00:00.000Z',
          tools: [
            {
              id: 't1',
              name: 'write_file',
              input: { path: 'exports/metrics.xlsx' },
              status: 'done',
            },
            {
              id: 't2',
              name: 'write_file',
              input: { path: 'exports/archive.zip' },
              status: 'done',
            },
          ],
        },
      ],
      {
        workspaceTarget: { kind: 'herdr', address: 'local-1' },
        workspaceCwd: '/tmp/ws',
      },
    )
    expect(discovered.map((d) => [d.title, d.kind])).toEqual([
      ['metrics.xlsx', 'spreadsheet'],
      ['archive.zip', 'archive'],
    ])
  })
})
