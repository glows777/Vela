/**
 * Media fixture generators (PNG / PDF) and live OOPIF PDF Viewer pixel verifier
 * for `verify-surfaces-live.ts` (`#1392` / `#1404`).
 */

import assert from 'node:assert/strict'
import { deflateSync } from 'node:zlib'
import type { Page } from 'playwright'

const PDF_VIEWER_EXTENSION_PREFIX =
  'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/'

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  let crc = 0xffffffff
  for (const buf of [tag, data]) {
    for (const byte of buf) {
      crc ^= byte
      for (let i = 0; i < 8; i++) {
        crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
      }
    }
  }
  const crcBuf = Buffer.alloc(4)
  crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0)
  return Buffer.concat([len, tag, data, crcBuf])
}

export function buildVerifyPngBase64(width: number, height: number): string {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const rows: Buffer[] = []
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3)
    row[0] = 0
    for (let x = 0; x < width; x++) {
      const border = x < 3 || y < 3 || x >= width - 3 || y >= height - 3
      const band = y >= 22 && y <= 46 && x >= 14 && x <= width - 14
      const idx = 1 + x * 3
      row[idx] = border ? 45 : band ? 31 : 244
      row[idx + 1] = border ? 45 : band ? 122 : 241
      row[idx + 2] = border ? 48 : band ? 83 : 235
    }
    rows.push(row)
  }
  const idat = deflateSync(Buffer.concat(rows))
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]).toString('base64')
}

export function buildVerifyPdfBytes(text: string): Buffer {
  const objects: string[] = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n',
  ]
  const stream = `BT /F1 28 Tf 72 680 Td (${text}) Tj ET`
  objects.push(
    `4 0 obj\n<< /Length ${Buffer.byteLength(stream, 'utf8')} >>\nstream\n${stream}\nendstream\nendobj\n`,
  )
  objects.push(
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  )
  let out = '%PDF-1.4\n'
  const offsets: number[] = [0]
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, 'utf8'))
    out += obj
  }
  const xrefPos = Buffer.byteLength(out, 'utf8')
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i < offsets.length; i++) {
    out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`
  return Buffer.from(out, 'utf8')
}

export async function verifyLibraryPdfRendered(
  page: Page,
  iframeSelector: string,
): Promise<{
  pageCount: number
  whiteRatio: number
  inkOnWhitePixels: number
}> {
  const deadline = Date.now() + 8_000
  let pageCount = 0
  while (Date.now() < deadline) {
    const extFrame = page
      .frames()
      .find((frame) => frame.url().startsWith(PDF_VIEWER_EXTENSION_PREFIX))
    if (extFrame) {
      const state = await extFrame
        .evaluate(() => {
          const viewer = document.querySelector('pdf-viewer') as {
            shadowRoot?: ShadowRoot | null
          } | null
          const sr = viewer?.shadowRoot
          const toolbar = sr?.querySelector('viewer-toolbar') as {
            shadowRoot?: ShadowRoot | null
          } | null
          const pageSelector = toolbar?.shadowRoot?.querySelector(
            'viewer-page-selector',
          ) as { docLength?: number; pageNo?: number } | null
          const errorDialog = sr?.querySelector('viewer-error-dialog')
          return {
            pageCount: Number(pageSelector?.docLength ?? 0),
            pageNo: Number(pageSelector?.pageNo ?? 0),
            hasErrorDialog: Boolean(errorDialog),
          }
        })
        .catch(() => ({ pageCount: 0, pageNo: 0, hasErrorDialog: false }))
      assert.equal(
        state.hasErrorDialog,
        false,
        'PDF viewer showed error dialog',
      )
      if (state.pageCount >= 1 && state.pageNo >= 1) {
        pageCount = state.pageCount
        break
      }
    }
    await Bun.sleep(60)
  }
  assert(pageCount >= 1, 'Library PDF viewer stayed blank (pageCount === 0)')
  const pngBuffer = await page.locator(iframeSelector).first().screenshot()
  const pixels = await page.evaluate(
    async (dataUrl) => {
      const img = new Image()
      await new Promise<void>((res, rej) => {
        img.onload = () => res()
        img.onerror = () => rej(new Error('Could not decode PDF screenshot'))
        img.src = dataUrl
      })
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      const ctx = canvas.getContext('2d')!
      ctx.drawImage(img, 0, 0)
      const startX = Math.floor(canvas.width * 0.25)
      const startY = Math.min(Math.floor(canvas.height * 0.18), 140)
      const sampleW = Math.max(1, canvas.width - startX - 10)
      const sampleH = Math.max(1, canvas.height - startY - 10)
      const { data } = ctx.getImageData(startX, startY, sampleW, sampleH)
      let total = 0
      let white = 0
      let minX = sampleW
      let maxX = 0
      let minY = sampleH
      let maxY = 0
      for (let y = 0; y < sampleH; y++) {
        for (let x = 0; x < sampleW; x++) {
          const i = (y * sampleW + x) * 4
          total++
          if (data[i]! > 235 && data[i + 1]! > 235 && data[i + 2]! > 235) {
            white++
            if (x < minX) minX = x
            if (x > maxX) maxX = x
            if (y < minY) minY = y
            if (y > maxY) maxY = y
          }
        }
      }
      let inkOnWhitePixels = 0
      if (white > 0 && maxX > minX + 10 && maxY > minY + 10) {
        for (let y = minY + 4; y < maxY - 4; y++) {
          for (let x = minX + 4; x < maxX - 4; x++) {
            const i = (y * sampleW + x) * 4
            if (data[i]! < 120 && data[i + 1]! < 120 && data[i + 2]! < 120) {
              inkOnWhitePixels++
            }
          }
        }
      }
      return { whiteRatio: total > 0 ? white / total : 0, inkOnWhitePixels }
    },
    `data:image/png;base64,${pngBuffer.toString('base64')}`,
  )
  assert(
    pixels.whiteRatio > 0.2 && pixels.inkOnWhitePixels > 20,
    `Library PDF iframe did not paint page content: ${JSON.stringify(pixels)}`,
  )
  return { pageCount, ...pixels }
}
