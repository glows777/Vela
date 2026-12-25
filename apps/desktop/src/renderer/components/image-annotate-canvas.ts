/**
 * Pure geometry, vector mark painting, and crisp PNG export helpers for
 * `ImageAnnotateDialog`. Uses normalized `[0, 1]` coordinates so marks stay
 * aligned across window resize and high-DPI export.
 */

import type { ComposerAttachment } from '../../shared/bridge.ts'
import { HERDR_MAX_PUT_BYTES } from '../../shared/herdr.ts'
import {
  parseDataUrlBase64,
  suggestedExportStem,
} from '../artifacts/media-export.ts'

export type AnnotateTool = 'rect' | 'arrow' | 'pen' | 'text'

export type NormalizedPoint = { x: number; y: number }

export type AnnotateMark =
  | {
      id: number
      tool: 'rect'
      color: string
      from: NormalizedPoint
      to: NormalizedPoint
    }
  | {
      id: number
      tool: 'arrow'
      color: string
      from: NormalizedPoint
      to: NormalizedPoint
    }
  | {
      id: number
      tool: 'pen'
      color: string
      points: NormalizedPoint[]
    }
  | {
      id: number
      tool: 'text'
      color: string
      at: NormalizedPoint
      text: string
    }

export type AnnotateColorPreset = {
  id: 'vermilion' | 'crimson' | 'amber' | 'green' | 'teal' | 'ink' | 'white'
  hex: string
}

/** Curated Paper & Ink annotation palette led by Vela's signature Vermilion ink. */
export const ANNOTATE_COLORS: readonly AnnotateColorPreset[] = [
  { id: 'vermilion', hex: '#e05a3e' },
  { id: 'crimson', hex: '#d93025' },
  { id: 'amber', hex: '#d97706' },
  { id: 'green', hex: '#1f7a53' },
  { id: 'teal', hex: '#2b6369' },
  { id: 'ink', hex: '#141416' },
  { id: 'white', hex: '#ffffff' },
]

const MAX_ANNOTATE_EXPORT_EDGE = 2048

export function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value))
}

export function isLightHex(hex: string): boolean {
  const clean = hex.replace('#', '')
  if (clean.length !== 6) return false
  const r = Number.parseInt(clean.slice(0, 2), 16)
  const g = Number.parseInt(clean.slice(2, 4), 16)
  const b = Number.parseInt(clean.slice(4, 6), 16)
  return 0.299 * r + 0.587 * g + 0.114 * b > 170
}

/** Computes export pixel dimensions capped at `maxEdge` while preserving aspect ratio. */
export function computeExportDimensions(
  naturalWidth: number,
  naturalHeight: number,
  maxEdge = MAX_ANNOTATE_EXPORT_EDGE,
): { width: number; height: number } {
  const w = Math.max(1, Math.round(naturalWidth))
  const h = Math.max(1, Math.round(naturalHeight))
  const largest = Math.max(w, h)
  if (largest <= maxEdge) return { width: w, height: h }
  const scale = maxEdge / largest
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  }
}

/** Returns true when a completed drag gesture is large enough to persist as a mark. */
export function isMeaningfulMark(mark: AnnotateMark): boolean {
  switch (mark.tool) {
    case 'rect':
    case 'arrow':
      return (
        Math.hypot(mark.to.x - mark.from.x, mark.to.y - mark.from.y) >= 0.01
      )
    case 'pen':
      return mark.points.length >= 2
    case 'text':
      return mark.text.trim().length > 0
  }
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
) {
  const r = Math.min(radius, Math.abs(w) / 2, Math.abs(h) / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.lineTo(x + w - r, y)
  ctx.quadraticCurveTo(x + w, y, x + w, y + r)
  ctx.lineTo(x + w, y + h - r)
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h)
  ctx.lineTo(x + r, y + h)
  ctx.quadraticCurveTo(x, y + h, x, y + h - r)
  ctx.lineTo(x, y + r)
  ctx.quadraticCurveTo(x, y, x + r, y)
  ctx.closePath()
}

/** Renders all vector marks onto a 2D canvas of size `(width, height)`. */
export function paintAnnotationMarks(
  ctx: CanvasRenderingContext2D,
  marks: readonly AnnotateMark[],
  width: number,
  height: number,
) {
  const minEdge = Math.max(1, Math.min(width, height))
  const strokeWidth = Math.max(2.5, Math.round(minEdge * 0.0065))

  for (const mark of marks) {
    ctx.save()
    ctx.strokeStyle = mark.color
    ctx.fillStyle = mark.color
    ctx.lineWidth = strokeWidth
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'

    if (mark.tool === 'rect') {
      const x0 = Math.min(mark.from.x, mark.to.x) * width
      const y0 = Math.min(mark.from.y, mark.to.y) * height
      const w = Math.abs(mark.to.x - mark.from.x) * width
      const h = Math.abs(mark.to.y - mark.from.y) * height
      if (w >= 1 && h >= 1) {
        drawRoundedRectPath(ctx, x0, y0, w, h, Math.min(8, strokeWidth * 2))
        ctx.stroke()
      }
    } else if (mark.tool === 'arrow') {
      const ax = mark.from.x * width
      const ay = mark.from.y * height
      const bx = mark.to.x * width
      const by = mark.to.y * height
      const angle = Math.atan2(by - ay, bx - ax)
      const headLen = Math.max(12, strokeWidth * 4.2)
      const shaftEndX = bx - headLen * 0.72 * Math.cos(angle)
      const shaftEndY = by - headLen * 0.72 * Math.sin(angle)

      ctx.beginPath()
      ctx.moveTo(ax, ay)
      ctx.lineTo(shaftEndX, shaftEndY)
      ctx.stroke()

      const spread = Math.PI / 6
      ctx.beginPath()
      ctx.moveTo(bx, by)
      ctx.lineTo(
        bx - headLen * Math.cos(angle - spread),
        by - headLen * Math.sin(angle - spread),
      )
      ctx.lineTo(
        bx - headLen * Math.cos(angle + spread),
        by - headLen * Math.sin(angle + spread),
      )
      ctx.closePath()
      ctx.fill()
    } else if (mark.tool === 'pen') {
      if (mark.points.length >= 2) {
        ctx.beginPath()
        ctx.moveTo(mark.points[0]!.x * width, mark.points[0]!.y * height)
        for (let i = 1; i < mark.points.length - 1; i++) {
          const cur = mark.points[i]!
          const next = mark.points[i + 1]!
          const midX = ((cur.x + next.x) / 2) * width
          const midY = ((cur.y + next.y) / 2) * height
          ctx.quadraticCurveTo(cur.x * width, cur.y * height, midX, midY)
        }
        const last = mark.points[mark.points.length - 1]!
        ctx.lineTo(last.x * width, last.y * height)
        ctx.stroke()
      }
    } else if (mark.tool === 'text') {
      const label = mark.text.trim()
      if (label) {
        const fontSize = Math.max(13, Math.round(minEdge * 0.028))
        const padX = Math.round(fontSize * 0.55)
        const padY = Math.round(fontSize * 0.34)
        ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Geist", sans-serif`
        ctx.textBaseline = 'middle'
        const metrics = ctx.measureText(label)
        const boxW = Math.ceil(metrics.width) + padX * 2
        const boxH = Math.ceil(fontSize * 1.25) + padY * 2
        const rawX = mark.at.x * width
        const rawY = mark.at.y * height
        const x = Math.min(Math.max(4, rawX), Math.max(4, width - boxW - 4))
        const y = Math.min(
          Math.max(4, rawY - boxH / 2),
          Math.max(4, height - boxH - 4),
        )
        drawRoundedRectPath(ctx, x, y, boxW, boxH, Math.round(boxH * 0.32))
        ctx.fillStyle = mark.color
        ctx.fill()
        ctx.lineWidth = Math.max(1, strokeWidth * 0.35)
        ctx.strokeStyle = isLightHex(mark.color)
          ? 'rgba(20, 20, 22, 0.25)'
          : 'rgba(255, 255, 255, 0.25)'
        ctx.stroke()
        ctx.fillStyle = isLightHex(mark.color) ? '#141416' : '#ffffff'
        ctx.fillText(label, x + padX, y + boxH / 2 + 0.5)
      }
    }

    ctx.restore()
  }
}

function approxBase64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
}

/**
 * Flattens the base `HTMLImageElement` and vector annotations onto an offscreen
 * canvas and encodes a PNG base64 payload bounded within `maxBytes`.
 */
export function exportAnnotatedPngBase64(
  image: HTMLImageElement,
  marks: readonly AnnotateMark[],
  maxBytes = HERDR_MAX_PUT_BYTES,
): { base64: string; byteLength: number } | { error: 'export' | 'too_large' } {
  const natW = image.naturalWidth || image.width
  const natH = image.naturalHeight || image.height
  if (natW <= 0 || natH <= 0) return { error: 'export' }

  let edge = MAX_ANNOTATE_EXPORT_EDGE
  for (let attempt = 0; attempt < 3; attempt++) {
    const { width, height } = computeExportDimensions(natW, natH, edge)
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return { error: 'export' }
    ctx.drawImage(image, 0, 0, width, height)
    paintAnnotationMarks(ctx, marks, width, height)
    const parsed = parseDataUrlBase64(canvas.toDataURL('image/png'))
    if (!parsed) return { error: 'export' }
    const byteLength = approxBase64Bytes(parsed.base64)
    if (byteLength <= maxBytes) {
      return { base64: parsed.base64, byteLength }
    }
    edge = Math.round(edge * 0.65)
  }
  return { error: 'too_large' }
}

/** Builds a ready-to-attach `ComposerAttachment` for an exported annotated PNG. */
export function buildAnnotatedAttachment(
  sourceName: string,
  base64: string,
  byteLength: number,
): ComposerAttachment {
  const stem = suggestedExportStem(sourceName, 'image')
  const name = `annotated-${stem}.png`
  return {
    id: crypto.randomUUID(),
    name,
    size: byteLength,
    isImage: true,
    mimeType: 'image/png',
    dataBase64: base64,
  }
}
