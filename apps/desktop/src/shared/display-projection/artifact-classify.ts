/**
 * Pure Electron-free, DOM-free inline Artifact classification, title derivation,
 * source metrics, bounded `inlineSource` sizing, and raw unfenced HTML/SVG
 * extraction shared across Desktop and VelaMobile projections.
 */

import type { ArtifactInlineLanguage } from '../artifacts.ts'
import { truncatePreviewUtf8 } from '../herdr-live-match.ts'
import type {
  CanonicalDisplayArtifactCard,
  CanonicalDisplayArtifactKind,
} from './types.ts'

/** Safe upper bounds for inline code blocks rendered directly by iOS `Textual`. */
const SAFE_INLINE_CODE_MAX_LINES = 36
const SAFE_INLINE_CODE_MAX_BYTES = 1_500
const SAFE_INLINE_CODE_MAX_LINE_CHARS = 280

/** Hard UTF-8 byte cap for `inlineSource` riding on wire `artifact_card` segments. */
export const MAX_ARTIFACT_INLINE_SOURCE_BYTES = 16 * 1024

const RAW_DOCUMENT_MIN_LINES = 12
const RAW_DOCUMENT_MIN_BYTES = 600
const TITLE_SCAN_PREFIX_CHARS = 8_192

const utf8Encoder = new TextEncoder()

export type SourceStats = {
  readonly lineCount: number
  readonly nonEmptyLines: number
  readonly byteLength: number
  readonly maxLineChars: number
}

export function measureSourceStats(source: string): SourceStats {
  const byteLength = utf8Encoder.encode(source).byteLength
  if (!source) {
    return { lineCount: 0, nonEmptyLines: 0, byteLength: 0, maxLineChars: 0 }
  }
  let lineCount = 0
  let nonEmptyLines = 0
  let maxLineChars = 0
  let currentLineChars = 0
  let currentLineHasNonWs = false

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!
    if (ch === '\n') {
      lineCount++
      if (currentLineHasNonWs) nonEmptyLines++
      if (currentLineChars > maxLineChars) maxLineChars = currentLineChars
      currentLineChars = 0
      currentLineHasNonWs = false
    } else if (ch !== '\r') {
      currentLineChars++
      if (ch !== ' ' && ch !== '\t') currentLineHasNonWs = true
    }
  }
  lineCount++
  if (currentLineHasNonWs) nonEmptyLines++
  if (currentLineChars > maxLineChars) maxLineChars = currentLineChars
  return { lineCount, nonEmptyLines, byteLength, maxLineChars }
}

export function boundInlineSource(
  source: string | undefined,
  maxBytes = MAX_ARTIFACT_INLINE_SOURCE_BYTES,
): { inlineSource?: string; inlineSourceTruncated?: boolean } {
  if (!source) return {}
  const bounded = truncatePreviewUtf8(source, maxBytes)
  if (bounded.length < source.length) {
    return { inlineSource: bounded, inlineSourceTruncated: true }
  }
  return { inlineSource: bounded }
}

export function basenamePosix(rawPath: string): string {
  const clean = rawPath.replaceAll('\\', '/').replace(/\/+$/, '')
  const slash = clean.lastIndexOf('/')
  return slash >= 0 ? clean.slice(slash + 1) : clean
}

export function normalizeInlineArtifactLanguage(
  raw: string,
): ArtifactInlineLanguage | null {
  const lower = raw.trim().toLowerCase()
  if (lower === 'html' || lower === 'htm') return 'html'
  if (lower === 'svg') return 'svg'
  if (lower === 'jsx') return 'jsx'
  if (lower === 'tsx') return 'tsx'
  if (lower === 'mermaid' || lower === 'mmd') return 'mermaid'
  return null
}

/**
 * Determines whether a fenced `html` / `svg` / `jsx` / `tsx` / `mermaid` block is
 * substantial enough to present as a standalone Artifact card rather than a snippet.
 */
export function isSubstantialInlineArtifact(
  language: ArtifactInlineLanguage,
  content: string,
): boolean {
  const trimmed = content.trim()
  if (!trimmed) return false
  if (language === 'mermaid') return trimmed.length >= 8

  const nonEmptyLines = trimmed
    .split('\n')
    .filter((line) => line.trim().length > 0).length

  if (language === 'svg') {
    return /<svg\b/i.test(trimmed) && /<\/svg>/i.test(trimmed)
  }

  if (language === 'html') {
    if (/<!doctype\s+html\b/i.test(trimmed) || /<html\b/i.test(trimmed)) {
      return true
    }
    const hasRichTag =
      /<(?:body|main|section|article|style|script|canvas|svg|form|table|header|nav|dialog)\b/i.test(
        trimmed,
      )
    const hasAnyTag = /<[a-z][a-z0-9-]*(?:\s|>)/i.test(trimmed)
    return (
      hasAnyTag &&
      ((hasRichTag && nonEmptyLines >= 4) ||
        nonEmptyLines >= 8 ||
        trimmed.length >= 220)
    )
  }

  const hasJsxTag = /<[A-Za-z][A-Za-z0-9.]*(?:\s|\/|>)/.test(trimmed)
  const hasComponentShape =
    /\b(?:export\s+default|function\s+[A-Z]|const\s+[A-Z][A-Za-z0-9]*\s*=|return\s*\()/.test(
      trimmed,
    )
  return (
    hasJsxTag &&
    hasComponentShape &&
    (nonEmptyLines >= 8 || trimmed.length >= 220)
  )
}

function splitCamelTitle(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function titleFromHtml(content: string): string {
  const prefix = content.slice(0, TITLE_SCAN_PREFIX_CHARS)
  const titleMatch = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(prefix)
  if (titleMatch?.[1]?.trim()) return titleMatch[1].trim()
  const h1Match = /<h1[^>]*>([^<]{1,120})<\/h1>/i.exec(prefix)
  if (h1Match?.[1]?.trim()) return h1Match[1].trim()
  return 'Interactive Preview'
}

function titleFromSvg(content: string): string {
  const prefix = content.slice(0, TITLE_SCAN_PREFIX_CHARS)
  const titleMatch = /<title[^>]*>([^<]{1,120})<\/title>/i.exec(prefix)
  if (titleMatch?.[1]?.trim()) return titleMatch[1].trim()
  const ariaMatch = /\baria-label=["']([^"']{1,120})["']/i.exec(prefix)
  if (ariaMatch?.[1]?.trim()) return ariaMatch[1].trim()
  return 'Vector Graphic'
}

function titleFromJsx(content: string): string {
  const prefix = content.slice(0, TITLE_SCAN_PREFIX_CHARS)
  const exportFn =
    /export\s+default\s+function\s+([A-Z][A-Za-z0-9_]*)/.exec(prefix) ??
    /function\s+([A-Z][A-Za-z0-9_]*)\s*\(/.exec(prefix) ??
    /const\s+([A-Z][A-Za-z0-9_]*)\s*(?::[^=]+)?=\s*(?:\(|async\s*\()/.exec(
      prefix,
    )
  if (exportFn?.[1]) return splitCamelTitle(exportFn[1])
  return 'Interactive Component'
}

function titleFromMermaid(content: string): string {
  const prefix = content.slice(0, TITLE_SCAN_PREFIX_CHARS)
  const commentTitle = /^\s*%%\s*title\s*:\s*(.+)$/im.exec(prefix)
  if (commentTitle?.[1]?.trim()) return commentTitle[1].trim().slice(0, 80)
  const directiveTitle = /^\s*title\s+(.+)$/im.exec(prefix)
  if (directiveTitle?.[1]?.trim()) return directiveTitle[1].trim().slice(0, 80)
  const first = prefix
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith('%%'))
  if (!first) return 'Diagram'
  if (/^(?:flowchart|graph)\b/i.test(first)) return 'Flowchart'
  if (/^sequenceDiagram\b/i.test(first)) return 'Sequence Diagram'
  if (/^classDiagram\b/i.test(first)) return 'Class Diagram'
  if (/^stateDiagram\b/i.test(first)) return 'State Diagram'
  if (/^erDiagram\b/i.test(first)) return 'Entity Diagram'
  if (/^(?:gantt|timeline)\b/i.test(first)) return 'Timeline'
  if (/^architecture\b/i.test(first)) return 'Architecture Diagram'
  if (/^pie\b/i.test(first)) return 'Pie Chart'
  if (/^mindmap\b/i.test(first)) return 'Mind Map'
  if (/^gitGraph\b/i.test(first)) return 'Git Graph'
  if (/^xychart/i.test(first)) return 'Chart'
  return 'Diagram'
}

export function titleFromMarkdown(
  content: string,
  fallbackPath?: string,
): string {
  const prefix = content.slice(0, TITLE_SCAN_PREFIX_CHARS)
  const heading = /^\s*#\s+(.+)$/m.exec(prefix)
  if (heading?.[1]?.trim()) return heading[1].trim().slice(0, 100)
  if (fallbackPath) return basenamePosix(fallbackPath)
  return 'Document'
}

export function deriveInlineArtifactTitle(
  language: ArtifactInlineLanguage,
  content: string,
): string {
  switch (language) {
    case 'html':
      return titleFromHtml(content)
    case 'svg':
      return titleFromSvg(content)
    case 'jsx':
    case 'tsx':
      return titleFromJsx(content)
    case 'mermaid':
      return titleFromMermaid(content)
  }
}

export function exceedsSafeInlineCodeBounds(stats: SourceStats): boolean {
  return (
    stats.lineCount > SAFE_INLINE_CODE_MAX_LINES ||
    stats.byteLength > SAFE_INLINE_CODE_MAX_BYTES ||
    stats.maxLineChars > SAFE_INLINE_CODE_MAX_LINE_CHARS
  )
}

function deriveCodeCardTitle(lang: string): string {
  const upper = lang.trim().toUpperCase()
  return !upper || upper === 'TEXT' ? 'Code Snippet' : `${upper} Code`
}

/**
 * Classifies a fenced code block as a standalone `CanonicalDisplayArtifactCard`
 * when it is a substantial inline artifact (`html`/`svg`/`jsx`/`tsx`/`mermaid`)
 * or exceeds safe inline code limits for iOS `Textual`. Returns `null` when the
 * fence should stay as a regular `code` segment.
 */
export function classifyFencedBlockToArtifact(input: {
  artifactId: string
  language: string
  body: string
  isClosed: boolean
  isStreaming: boolean
  maxInlineSourceBytes: number
}): CanonicalDisplayArtifactCard | null {
  const stats = measureSourceStats(input.body)
  const inlineLang = normalizeInlineArtifactLanguage(input.language)
  const exceeds = exceedsSafeInlineCodeBounds(stats)

  let shouldExtract = false
  if (inlineLang) {
    if (isSubstantialInlineArtifact(inlineLang, input.body) || exceeds) {
      shouldExtract = true
    } else if (
      !input.isClosed &&
      (stats.nonEmptyLines >= 3 || stats.byteLength >= 120)
    ) {
      shouldExtract = true
    }
  } else {
    shouldExtract = exceeds
  }

  if (!shouldExtract) return null

  const kind: CanonicalDisplayArtifactKind = inlineLang ?? 'code'
  const normalizedLang =
    inlineLang ?? (input.language.trim().toLowerCase() || 'text')
  const title = inlineLang
    ? deriveInlineArtifactTitle(inlineLang, input.body)
    : deriveCodeCardTitle(normalizedLang)
  const bounded = boundInlineSource(input.body, input.maxInlineSourceBytes)

  return {
    artifactId: input.artifactId,
    kind,
    title,
    language: normalizedLang,
    lineCount: stats.lineCount,
    byteLength: stats.byteLength,
    ...(input.isStreaming && !input.isClosed ? { isStreaming: true } : {}),
    previewRef: `inline:${input.artifactId}`,
    ...bounded,
  }
}

export type UnfencedSplitPiece =
  | { readonly kind: 'prose'; readonly text: string }
  | {
      readonly kind: 'artifact_card'
      readonly card: CanonicalDisplayArtifactCard
    }

/**
 * Extracts raw un-fenced standalone `<!DOCTYPE html>`, `<html>`, or `<svg>`
 * documents from prose lines outside container-nested code fences.
 */
export function extractRawUnfencedDocuments(
  markdown: string,
  options: {
    baseId: string
    isStreaming: boolean
    maxInlineSourceBytes: number
    nextArtifactOrdinal: () => number
    fencedLines?: ReadonlySet<number>
  },
): UnfencedSplitPiece[] {
  const lowerQuick = markdown.toLowerCase()
  if (
    !lowerQuick.includes('<!doctype html') &&
    !lowerQuick.includes('<html') &&
    !lowerQuick.includes('<svg')
  ) {
    return [{ kind: 'prose', text: markdown }]
  }

  const lines = markdown.split('\n')
  const pieces: UnfencedSplitPiece[] = []
  const proseLines: string[] = []
  let extractedAny = false

  const flushProse = () => {
    const text = proseLines.join('\n')
    proseLines.length = 0
    if (text.trim()) pieces.push({ kind: 'prose', text })
  }

  let i = 0
  while (i < lines.length) {
    if (options.fencedLines?.has(i)) {
      proseLines.push(lines[i]!)
      i++
      continue
    }
    const trimmedLower = lines[i]!.trim().toLowerCase()
    let kind: 'html' | 'svg' | null = null
    let closeTag = ''
    if (
      trimmedLower.startsWith('<!doctype html') ||
      trimmedLower.startsWith('<html')
    ) {
      kind = 'html'
      closeTag = '</html>'
    } else if (trimmedLower.startsWith('<svg')) {
      kind = 'svg'
      closeTag = '</svg>'
    }

    if (kind) {
      const docLines: string[] = []
      let j = i
      let foundClose = false
      while (j < lines.length && !options.fencedLines?.has(j)) {
        const line = lines[j]!
        docLines.push(line)
        if (line.toLowerCase().includes(closeTag)) {
          foundClose = true
          j++
          break
        }
        j++
      }
      const docText = docLines.join('\n')
      const stats = measureSourceStats(docText)
      const isSubstantial =
        foundClose ||
        stats.lineCount >= RAW_DOCUMENT_MIN_LINES ||
        stats.byteLength >= RAW_DOCUMENT_MIN_BYTES
      if (isSubstantial && (stats.lineCount >= 4 || stats.byteLength >= 220)) {
        flushProse()
        const artifactId = `${options.baseId}:art:${options.nextArtifactOrdinal()}`
        const bounded = boundInlineSource(docText, options.maxInlineSourceBytes)
        pieces.push({
          kind: 'artifact_card',
          card: {
            artifactId,
            kind,
            title: deriveInlineArtifactTitle(kind, docText),
            language: kind,
            lineCount: stats.lineCount,
            byteLength: stats.byteLength,
            ...(!foundClose && options.isStreaming
              ? { isStreaming: true }
              : {}),
            previewRef: `inline:${artifactId}`,
            ...bounded,
          },
        })
        extractedAny = true
        i = j
        continue
      }
    }

    proseLines.push(lines[i]!)
    i++
  }

  flushProse()
  return extractedAny ? pieces : [{ kind: 'prose', text: markdown }]
}
