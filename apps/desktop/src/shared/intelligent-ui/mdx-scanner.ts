/**
 * Zero-throw allowlist MDX scanner and fast-gate detector for Vela Intelligent UI.
 *
 * Pure TypeScript with zero DOM, Node, or React imports so Desktop main,
 * renderer, worker, and Mobile Bridge share identical full-message MDX parsing.
 */

import { findJsxBlockEnd, scanJsBalanced } from './jsx-lex.ts'
import {
  type ActiveFence,
  isIdentChar,
  type MdxTextPart,
  matchFenceLine,
  parseMarkdownParts,
  skipInlineCodeSpan,
} from './mdx-expr.ts'
import { VELA_UI_PRIMITIVES } from './types.ts'

export type { MdxTextPart }

export type MdxSegment =
  | {
      readonly kind: 'static-markdown'
      readonly markdown: string
      readonly start: number
      readonly end: number
    }
  | {
      readonly kind: 'reactive-markdown'
      readonly parts: readonly MdxTextPart[]
      readonly raw: string
      readonly start: number
      readonly end: number
    }
  | {
      readonly kind: 'js-block'
      readonly code: string
      readonly closed: boolean
      readonly start: number
      readonly end: number
    }
  | {
      readonly kind: 'jsx-block'
      readonly code: string
      readonly closed: boolean
      readonly start: number
      readonly end: number
    }

export type MdxScanOptions = {
  readonly streaming?: boolean
}

export type MdxScanResult = {
  readonly segments: readonly MdxSegment[]
  readonly hasMdxSignal: boolean
  readonly hasUnclosedTailJs: boolean
}

const JS_OPEN_TAG = 'vela-js'
const JS_CLOSE_TAG = '</vela-js>'

const TOP_LEVEL_MDX_TAGS: ReadonlySet<string> = new Set<string>([
  ...VELA_UI_PRIMITIVES,
  'Svg',
])

const ALL_SIGNAL_NAMES: readonly string[] = [JS_OPEN_TAG, ...TOP_LEVEL_MDX_TAGS]

function isHws(ch: string): boolean {
  return ch === ' ' || ch === '\t'
}

function matchJsBlockOpen(source: string, pos: number): number {
  if (source[pos] !== '<') return -1
  const endName = pos + 1 + JS_OPEN_TAG.length
  if (source.slice(pos + 1, endName) !== JS_OPEN_TAG) return -1
  if (endName >= source.length) return -1
  const boundary = source[endName]!
  return boundary === '>' ||
    boundary === ' ' ||
    boundary === '\t' ||
    boundary === '\r' ||
    boundary === '\n'
    ? endName
    : -1
}

function matchAllowlistedTag(source: string, pos: number): string | null {
  if (source[pos] !== '<') return null
  if (pos > 0 && isIdentChar(source[pos - 1]!)) return null
  const len = source.length
  let end = pos + 1
  if (end >= len || !/[A-Z]/.test(source[end]!)) return null
  while (end < len && /[A-Za-z0-9_-]/.test(source[end]!)) end++
  const tagName = source.slice(pos + 1, end)
  if (!TOP_LEVEL_MDX_TAGS.has(tagName) || end >= len) return null
  const next = source[end]!
  if (
    next === '>' ||
    next === ' ' ||
    next === '\t' ||
    next === '\r' ||
    next === '\n'
  ) {
    return tagName
  }
  return next === '/' && end + 1 < len && source[end + 1] === '>'
    ? tagName
    : null
}

function isPendingTagPrefixAtTail(source: string, pos: number): boolean {
  if (source[pos] !== '<') return false
  const tail = source.slice(pos + 1)
  if (tail.includes('>') || tail.includes('\n')) return false
  if (tail.length === 0) return true
  if (tail.startsWith('/')) return JS_CLOSE_TAG.startsWith(`<${tail}`)
  if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(tail)) return false
  return ALL_SIGNAL_NAMES.some((name) => name.startsWith(tail))
}

/**
 * Scans from `from` through the end of the line (extending `curLineEnd` across
 * newlines whenever an inline backtick code span spans multiple lines so
 * subsequent lines inside the backtick span are never misparsed as MDX).
 */
function scanLineForInlineJs(
  source: string,
  from: number,
  initialLineEnd: number,
): { readonly jsPos: number; readonly nextLineStart: number } {
  const len = source.length
  let curLineEnd = initialLineEnd
  let i = from
  while (i < curLineEnd) {
    const ch = source[i]!
    if (ch === '`') {
      i = skipInlineCodeSpan(source, i)
      if (i > curLineEnd) {
        const nl = source.indexOf('\n', i)
        curLineEnd = nl < 0 ? len : nl
      }
      continue
    }
    if (
      ch === '<' &&
      (i === 0 || !isIdentChar(source[i - 1]!)) &&
      matchJsBlockOpen(source, i) >= 0
    ) {
      return {
        jsPos: i,
        nextLineStart: curLineEnd < len ? curLineEnd + 1 : len,
      }
    }
    i++
  }
  return {
    jsPos: -1,
    nextLineStart: curLineEnd < len ? curLineEnd + 1 : len,
  }
}

function advanceAfterBlock(source: string, pos: number): number {
  const len = source.length
  let next = pos
  while (next < len && isHws(source[next]!)) next++
  if (next < len && source[next] === '\r') next++
  if (next < len && source[next] === '\n') next++
  return next
}

function scanJsBlock(
  source: string,
  start: number,
): { readonly code: string; readonly closed: boolean; readonly end: number } {
  const gt = source.indexOf('>', start + 1 + JS_OPEN_TAG.length)
  if (gt < 0) return { code: '', closed: false, end: source.length }
  const bodyStart = gt + 1
  const closeIdx = scanJsBalanced(source, bodyStart, { stopTag: JS_CLOSE_TAG })
  if (closeIdx < 0) {
    return {
      code: source.slice(bodyStart),
      closed: false,
      end: source.length,
    }
  }
  return {
    code: source.slice(bodyStart, closeIdx),
    closed: true,
    end: closeIdx + JS_CLOSE_TAG.length,
  }
}

/**
 * Zero-overhead fast gate deciding whether an assistant message uses full-message
 * Vela MDX (`<vela-js>` or a top-level allowlisted Vela primitive/`<Svg>` tag).
 *
 * Skips fenced code blocks (` ``` ` / `~~~`) and inline backtick spans so plain
 * Markdown, TypeScript generics (`Array<T>`), HTML/JSX tutorials, JSON, and
 * historical ` ```vela-ui ` blocks always return `false`.
 */
export function hasVelaMdxSignal(source: string): boolean {
  if (!source.includes('<')) return false
  const len = source.length
  let activeFence: ActiveFence | null = null
  let lineStart = 0

  while (lineStart < len) {
    let lineEnd = source.indexOf('\n', lineStart)
    if (lineEnd < 0) lineEnd = len

    const fence = matchFenceLine(source, lineStart, activeFence)
    if (fence) {
      activeFence = activeFence ? null : { char: fence.char, len: fence.len }
      lineStart = lineEnd + 1
      continue
    }

    if (!activeFence) {
      let p = lineStart
      while (p < lineEnd && isHws(source[p]!)) p++
      if (p < lineEnd && source[p] === '<') {
        if (matchJsBlockOpen(source, p) >= 0) return true
        if (matchAllowlistedTag(source, p) !== null) return true
      }
      const lineScan = scanLineForInlineJs(source, p, lineEnd)
      if (lineScan.jsPos >= 0) return true
      lineStart = lineScan.nextLineStart
      continue
    }

    lineStart = lineEnd + 1
  }

  return false
}

/**
 * Splits a Markdown stretch on blank lines (`\n[ \t]*\n`) while keeping fenced
 * code blocks intact as single chunks so each top-level paragraph/table/code
 * block gets its own `<Markdown>` 8 KiB budget.
 */
function splitMarkdownBlocks(
  raw: string,
  baseOffset: number,
): Array<{
  readonly text: string
  readonly start: number
  readonly end: number
}> {
  const blocks: Array<{ text: string; start: number; end: number }> = []
  const len = raw.length
  let activeFence: ActiveFence | null = null
  let blockStart = -1
  let blockEnd = -1
  let lineStart = 0

  const flush = () => {
    if (blockStart >= 0 && blockEnd > blockStart) {
      const slice = raw.slice(blockStart, blockEnd)
      if (slice.trim().length > 0) {
        blocks.push({
          text: slice,
          start: baseOffset + blockStart,
          end: baseOffset + blockEnd,
        })
      }
    }
    blockStart = -1
    blockEnd = -1
  }

  while (lineStart < len) {
    let lineEnd = raw.indexOf('\n', lineStart)
    const nextLineStart = lineEnd < 0 ? len : lineEnd + 1
    if (lineEnd < 0) lineEnd = len

    const fence = matchFenceLine(raw, lineStart, activeFence)
    if (fence) {
      activeFence = activeFence ? null : { char: fence.char, len: fence.len }
      if (blockStart < 0) blockStart = lineStart
      blockEnd = lineEnd
      lineStart = nextLineStart
      continue
    }

    if (!activeFence && raw.slice(lineStart, lineEnd).trim().length === 0) {
      flush()
    } else {
      if (blockStart < 0) blockStart = lineStart
      blockEnd = lineEnd
    }
    lineStart = nextLineStart
  }

  flush()
  return blocks
}

/**
 * Segments a full assistant message into `StaticMarkdown`, `ReactiveMarkdown`,
 * `JsBlock`, and `JsxBlock` pieces without ever throwing.
 */
export function scanVelaMdx(
  source: string,
  options: MdxScanOptions = {},
): MdxScanResult {
  const streaming = options.streaming === true
  const segments: MdxSegment[] = []
  let hasMdxSignal = false
  let hasUnclosedTailJs = false
  const len = source.length
  let mdStart = 0
  let pos = 0
  let activeFence: ActiveFence | null = null

  const emitMarkdownRange = (
    rangeStart: number,
    rangeEnd: number,
    isTail: boolean,
  ) => {
    if (rangeEnd <= rangeStart) return
    const blocks = splitMarkdownBlocks(
      source.slice(rangeStart, rangeEnd),
      rangeStart,
    )
    for (let b = 0; b < blocks.length; b++) {
      const blk = blocks[b]!
      const { parts, hasExpr } = parseMarkdownParts(
        blk.text,
        isTail && b === blocks.length - 1,
      )
      if (parts.length === 0) continue
      if (hasExpr) {
        segments.push({
          kind: 'reactive-markdown',
          parts,
          raw: blk.text,
          start: blk.start,
          end: blk.end,
        })
      } else {
        const text = parts
          .map((p) => (p.kind === 'text' ? p.value : ''))
          .join('')
        if (text.trim().length > 0) {
          segments.push({
            kind: 'static-markdown',
            markdown: text,
            start: blk.start,
            end: blk.end,
          })
        }
      }
    }
  }

  const consumeJsBlock = (jsStart: number, mdFlushEnd: number): number => {
    emitMarkdownRange(mdStart, mdFlushEnd, false)
    hasMdxSignal = true
    const js = scanJsBlock(source, jsStart)
    if (!js.closed) hasUnclosedTailJs = true
    segments.push({
      kind: 'js-block',
      code: js.code,
      closed: js.closed,
      start: jsStart,
      end: js.end,
    })
    return advanceAfterBlock(source, js.end)
  }

  while (pos < len) {
    let lineEnd = source.indexOf('\n', pos)
    const nextLineStart = lineEnd < 0 ? len : lineEnd + 1
    if (lineEnd < 0) lineEnd = len

    const fence = matchFenceLine(source, pos, activeFence)
    if (fence) {
      activeFence = activeFence ? null : { char: fence.char, len: fence.len }
      pos = nextLineStart
      continue
    }
    if (activeFence) {
      pos = nextLineStart
      continue
    }

    let p = pos
    while (p < lineEnd && isHws(source[p]!)) p++

    if (p < lineEnd && matchJsBlockOpen(source, p) >= 0) {
      pos = consumeJsBlock(p, pos)
      mdStart = pos
      continue
    }

    if (p < lineEnd && matchAllowlistedTag(source, p) !== null) {
      emitMarkdownRange(mdStart, pos, false)
      hasMdxSignal = true
      const jsx = findJsxBlockEnd(source, p)
      segments.push({
        kind: 'jsx-block',
        code: source.slice(p, jsx.end),
        closed: jsx.closed,
        start: p,
        end: jsx.end,
      })
      pos = advanceAfterBlock(source, jsx.end)
      mdStart = pos
      continue
    }

    if (
      streaming &&
      nextLineStart >= len &&
      p < lineEnd &&
      isPendingTagPrefixAtTail(source, p)
    ) {
      emitMarkdownRange(mdStart, pos, false)
      mdStart = len
      pos = len
      break
    }

    const lineScan = scanLineForInlineJs(source, p, lineEnd)
    if (lineScan.jsPos >= 0) {
      pos = consumeJsBlock(lineScan.jsPos, lineScan.jsPos)
      mdStart = pos
      continue
    }

    pos = lineScan.nextLineStart
  }

  emitMarkdownRange(mdStart, len, streaming)
  return { segments, hasMdxSignal, hasUnclosedTailJs }
}
