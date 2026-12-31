import { deflateRawSync } from 'node:zlib'

export type ZipEntrySpec = {
  name: string
  data?: Uint8Array | string
  method?: 0 | 8
  spoofUncompressedSize?: number
}

/** Pure in-memory ZIP writer using built-in `node:zlib` (`deflateRawSync`) for deterministic tests. */
export function buildZipBuffer(entries: readonly ZipEntrySpec[]): Uint8Array {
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

export function makeMinimalXlsx(
  sheetName = 'Summary',
  colA = 'Metric',
  colB = 'Parity22',
): Uint8Array {
  return buildZipBuffer([
    {
      name: 'xl/workbook.xml',
      data: `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${sheetName}" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      data: `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>${colA}</t></is></c><c r="B1" t="inlineStr"><is><t>${colB}</t></is></c></row></sheetData></worksheet>`,
    },
  ])
}

export function makeMinimalDocx(text = 'Project Parity Proposal'): Uint8Array {
  return buildZipBuffer([
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`,
    },
  ])
}

export function makeMinimalPptx(text = 'Q1 Deck Slide One'): Uint8Array {
  return buildZipBuffer([
    {
      name: 'ppt/slides/slide1.xml',
      data: `<?xml version="1.0"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`,
    },
  ])
}

export function makeMinimalZip(
  entryName = 'notes/readme.txt',
  content = 'Archive inspection content',
): Uint8Array {
  return buildZipBuffer([{ name: entryName, data: content }])
}
