/**
 * Pure plain-Markdown streaming holdback and non-destructive inline syntax
 * healing (`heldTableRow`, Setext-underline holdback, unclosed emphasis /
 * strikethrough / code spans / pending links respecting KaTeX `$...$` spans),
 * plus strict CodeLink URL validation and RFC 4180 CSV serialization.
 *
 * Zero React, DOM, or Node imports.
 */

import { holdbackIncompleteFenceTail } from './streaming-fence-holdback.ts'
import {
  holdbackPartialTagOrAlertTail,
  holdbackSetextUnderlineTail,
  holdbackTableHeaderTail,
  inspectTailBlockState,
  isEscaped,
} from './streaming-markdown-holdback.ts'

export {
  advanceIncrementalMarkdownSplit,
  createIncrementalMarkdownSplitState,
  type IncrementalMarkdownSplitState,
  type StableMarkdownBlock,
} from './streaming-markdown-split.ts'

export type StreamingHealResult = {
  /** Held-back real source characters (excludes synthetic closing suffixes). */
  readonly sourceText: string
  /** Healed Markdown string for live streaming display (`live === true`). */
  readonly healedText: string
  /** Length of `sourceText`. */
  readonly sourceLen: number
}

const TRAILING_WS_RE = /[ \t]+$/
const ENV_VAR_PREFIX_RE = /^\$[A-Z_][A-Z0-9_]*(?:[\s,.;:!?)/]|$)/
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0 controls in URLs
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

function isAsciiDigit(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return code >= 48 && code <= 57
}

function isAsciiAlphaNum(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  )
}

function isWhitespace(ch: string | undefined): boolean {
  return (
    ch === undefined || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
  )
}

function isPunctuation(ch: string | undefined): boolean {
  return Boolean(ch && /[\p{P}\p{S}]/u.test(ch))
}

function scanBacktickSpanEnd(text: string, openPos: number): number {
  let len = 0
  while (openPos + len < text.length && text[openPos + len] === '`') len++
  let cursor = openPos + len
  while (cursor < text.length) {
    if (text[cursor] !== '`') {
      cursor++
      continue
    }
    let closeLen = 0
    while (cursor + closeLen < text.length && text[cursor + closeLen] === '`') {
      closeLen++
    }
    if (closeLen === len) return cursor + closeLen
    cursor += closeLen
  }
  return -1
}

function findOpenCodeSpanTicks(para: string): number {
  let i = 0
  while (i < para.length) {
    if (para[i] === '\\') {
      i += 2
      continue
    }
    if (para[i] === '`') {
      let ticks = 0
      while (i + ticks < para.length && para[i + ticks] === '`') ticks++
      const close = scanBacktickSpanEnd(para, i)
      if (close < 0) return i + ticks === para.length ? 0 : ticks
      i = close
      continue
    }
    i++
  }
  return 0
}

function trimTrailingInlineMarkers(para: string): string {
  let current = para
  for (;;) {
    const trimmed = current.replace(TRAILING_WS_RE, '')
    if (!trimmed) return current
    if (trimmed.endsWith('![') && !isEscaped(trimmed, trimmed.length - 2)) {
      current = trimmed.slice(0, -2)
      continue
    }
    const last = trimmed[trimmed.length - 1]!
    if (last === '[' && !isEscaped(trimmed, trimmed.length - 1)) {
      current = trimmed.slice(0, -1)
      continue
    }
    if (last === '\\') {
      let run = 0
      while (
        run < trimmed.length &&
        trimmed[trimmed.length - 1 - run] === '\\'
      ) {
        run++
      }
      if ((run & 1) === 1) {
        current = trimmed.slice(0, -1)
        continue
      }
      return current
    }
    if (last === '`') {
      let k = trimmed.length
      while (k > 0 && trimmed[k - 1] === '`') k--
      const run = trimmed.length - k
      const before = trimmed.slice(0, k)
      if (findOpenCodeSpanTicks(before) !== run) {
        current = before
        continue
      }
      return current
    }
    if (last === '*' || last === '_' || last === '~') {
      let k = trimmed.length
      while (k > 0 && trimmed[k - 1] === last) k--
      const prevCh = k > 0 ? trimmed[k - 1] : undefined
      const opening =
        k === 0 || prevCh === ' ' || prevCh === '\t' || prevCh === '\n'
      if (opening && !isEscaped(trimmed, k)) {
        if (
          last === '*' &&
          trimmed.length - k === 1 &&
          (k === 0 || prevCh === '\n')
        ) {
          return current
        }
        current = trimmed.slice(0, k)
        continue
      }
    }
    return current
  }
}

/** Skips a closed `$...$` or `$$...$$` math span starting at `pos`, or returns -1 (unclosed math) / 0 (currency). */
function skipMathSpan(para: string, pos: number): number {
  if (para[pos + 1] === '$') {
    for (let j = pos + 2; j + 1 < para.length; j++) {
      if (para[j] === '\\') {
        j++
        continue
      }
      if (para[j] === '$' && para[j + 1] === '$') return j + 2
    }
    return -1
  }
  if (
    isAsciiAlphaNum(para[pos - 1]) ||
    pos + 1 >= para.length ||
    isWhitespace(para[pos + 1])
  ) {
    return 0
  }
  for (let j = pos + 1; j < para.length; j++) {
    const ch = para[j]!
    if (ch === '\\') {
      j++
      continue
    }
    if (ch === '`') {
      if (scanBacktickSpanEnd(para, j) >= 0) break
      continue
    }
    if (ch !== '$') continue
    if (para[j + 1] === '$') break
    const prev = para[j - 1]
    const next = para[j + 1]
    const validClose =
      !isWhitespace(prev) &&
      !isAsciiDigit(next) &&
      !(
        (prev === '/' || prev === ':' || prev === '=' || prev === '@') &&
        isAsciiAlphaNum(next) &&
        !isAsciiDigit(next)
      ) &&
      !(
        (prev === '(' || prev === '[') &&
        (j - 2 <= pos || isWhitespace(para[j - 2]))
      )
    if (validClose) return j + 1
    break
  }
  if (isAsciiDigit(para[pos + 1])) return 0
  const rest = para.slice(pos)
  if (ENV_VAR_PREFIX_RE.test(rest) && !/[\\^{}]/.test(rest)) return 0
  return -1
}

function pendingLinkCloser(para: string): string {
  let i = 0
  let lastDest = -1
  let lastOpenBracket = -1
  while (i < para.length) {
    const ch = para[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '`') {
      const close = scanBacktickSpanEnd(para, i)
      if (close < 0) return ''
      i = close
      continue
    }
    if (ch === '$') {
      const next = skipMathSpan(para, i)
      if (next < 0) return ''
      if (next > 0) {
        i = next
        continue
      }
    }
    if (ch === '[' && para[i - 1] !== '!') {
      lastOpenBracket = i
    } else if (
      ch === ']' &&
      para[i + 1] === '(' &&
      lastOpenBracket >= 0 &&
      !para.slice(lastOpenBracket + 1, i).includes('\n')
    ) {
      lastDest = i + 2
      i += 2
      continue
    }
    i++
  }
  if (lastDest < 0) return ''
  const rest = para.slice(lastDest)
  if (rest.startsWith('<')) {
    return rest.includes('>') || rest.includes('\n') ? '' : '>)'
  }
  let depth = 0
  for (let j = 0; j < rest.length; j++) {
    const ch = rest[j]!
    if (ch === '\\') {
      j++
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      if (depth === 0) return ''
      depth--
    } else if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      return ''
    }
  }
  return ')'.repeat(depth + 1)
}

function skipLinkDestination(text: string, openParenIdx: number): number {
  let i = openParenIdx + 1
  if (text[i] === '<') {
    i++
    while (i < text.length) {
      if (text[i] === '\\') {
        i += 2
        continue
      }
      if (text[i] === '>') {
        i++
        break
      }
      i++
    }
  }
  let depth = 0
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '(') depth++
    else if (ch === ')') {
      if (depth === 0) return i + 1
      depth--
    } else if (ch === '\n') {
      return -1
    }
    i++
  }
  return -1
}

function skipAutolink(text: string, ltIdx: number): number {
  const gt = text.indexOf('>', ltIdx + 1)
  if (gt < 0) return -1
  return /^https?:\/\/\S+$/i.test(text.slice(ltIdx + 1, gt)) ? gt + 1 : -1
}

type DelimiterEntry = { char: '*' | '_' | '~'; len: number }

function findOpenerIndex(
  stack: readonly DelimiterEntry[],
  ch: '*' | '_' | '~',
): number {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i]!.char === ch) return i
  }
  return -1
}

function computeEmphasisAndStrikeClosers(para: string): string {
  const stack: DelimiterEntry[] = []
  let lineStart = true
  let i = 0
  const coreEnd = para.replace(TRAILING_WS_RE, '').length

  while (i < coreEnd) {
    const ch = para[i]!
    if (ch === '\n') {
      lineStart = true
      i++
      continue
    }
    if (ch === '\\') {
      lineStart = false
      i += 2
      continue
    }
    if (ch === '`') {
      lineStart = false
      const close = scanBacktickSpanEnd(para, i)
      if (close < 0) break
      i = close
      continue
    }
    if (ch === ']' && para[i + 1] === '(') {
      lineStart = false
      const afterLink = skipLinkDestination(para, i + 1)
      if (afterLink > 0) {
        i = afterLink
        continue
      }
    }
    if (ch === '<') {
      lineStart = false
      const afterAuto = skipAutolink(para, i)
      if (afterAuto > 0) {
        i = afterAuto
        continue
      }
    }
    if (ch === '$') {
      lineStart = false
      const next = skipMathSpan(para, i)
      if (next < 0) break
      if (next > 0) {
        i = next
        continue
      }
      i++
      continue
    }

    if (ch === '*' || ch === '_' || ch === '~') {
      let run = 0
      while (i + run < coreEnd && para[i + run] === ch) run++
      const before = i > 0 ? para[i - 1] : undefined
      const after = i + run < coreEnd ? para[i + run] : undefined

      if (
        lineStart &&
        ch === '*' &&
        run === 1 &&
        (after === ' ' || after === '\t')
      ) {
        lineStart = false
        i += run
        continue
      }
      lineStart = false

      if (ch === '~') {
        if (run === 1) {
          if (
            i + run === coreEnd &&
            stack.length > 0 &&
            stack[stack.length - 1]!.char === '~' &&
            stack[stack.length - 1]!.len === 2
          ) {
            stack[stack.length - 1]!.len = 1
          }
          i += run
          continue
        }
        if (run === 2) {
          const idx = findOpenerIndex(stack, '~')
          if (idx >= 0) stack.splice(idx, 1)
          else stack.push({ char: '~', len: 2 })
        }
        i += run
        continue
      }

      if (
        ch === '*' &&
        run === 1 &&
        isAsciiAlphaNum(before) &&
        isAsciiAlphaNum(after) &&
        !stack.some((entry) => entry.char === '*' && entry.len % 2 === 1)
      ) {
        i += run
        continue
      }

      const beforeWs = isWhitespace(before)
      const afterWs = isWhitespace(after)
      const beforePunct = isPunctuation(before)
      const afterPunct = isPunctuation(after)
      const leftFlanking = !afterWs && (!afterPunct || beforeWs || beforePunct)
      const rightFlanking = !beforeWs && (!beforePunct || afterWs || afterPunct)

      const canOpen =
        ch === '_'
          ? leftFlanking && (!rightFlanking || beforePunct)
          : leftFlanking
      const canClose =
        ch === '_'
          ? rightFlanking && (!leftFlanking || afterPunct)
          : rightFlanking

      if (
        run === 1 &&
        i + run === coreEnd &&
        rightFlanking &&
        stack.length > 0 &&
        stack[stack.length - 1]!.char === ch &&
        stack[stack.length - 1]!.len >= 2
      ) {
        stack[stack.length - 1]!.len -= 1
        i += run
        continue
      }

      let remaining = run
      if (canClose) {
        while (remaining > 0) {
          const matchIdx = findOpenerIndex(stack, ch)
          if (matchIdx < 0) break
          const opener = stack[matchIdx]!
          const take =
            opener.len >= 2 && remaining >= 2
              ? 2
              : Math.min(opener.len, remaining)
          opener.len -= take
          remaining -= take
          if (opener.len === 0) stack.splice(matchIdx, stack.length - matchIdx)
          else stack.splice(matchIdx + 1)
        }
      }
      if (remaining > 0 && canOpen) {
        stack.push({ char: ch, len: Math.min(remaining, 3) })
      }
      i += run
      continue
    }

    if (ch !== ' ' && ch !== '\t') lineStart = false
    i++
  }

  let closers = ''
  for (let s = stack.length - 1; s >= 0; s--) {
    closers += stack[s]!.char.repeat(stack[s]!.len)
  }
  return closers
}

/**
 * Applies streaming holdback and non-destructive inline syntax healing to a
 * live plain-Markdown tail (`live === true`). Committed source is never mutated.
 */
export function healStreamingMarkdownTail(
  rawTail: string,
): StreamingHealResult {
  if (!rawTail) return { sourceText: '', healedText: '', sourceLen: 0 }

  let source = holdbackIncompleteFenceTail(rawTail)
  if (!source) return { sourceText: '', healedText: '', sourceLen: 0 }

  const ctx = inspectTailBlockState(source)
  if (ctx.inFence || ctx.inMathBlock || ctx.inIndentedCode) {
    return { sourceText: source, healedText: source, sourceLen: source.length }
  }

  source = holdbackPartialTagOrAlertTail(source)
  source = holdbackTableHeaderTail(source)
  source = holdbackSetextUnderlineTail(source)
  if (!source) return { sourceText: '', healedText: '', sourceLen: 0 }

  if (/\n[ \t]*\r?\n[ \t]*$/.test(source)) {
    return { sourceText: source, healedText: source, sourceLen: source.length }
  }

  const paraStart = Math.min(ctx.activeParaStart, source.length)

  const prefix = source.slice(0, paraStart)
  const rawPara = source.slice(paraStart)
  const trimmedPara = trimTrailingInlineMarkers(rawPara)
  const sourceText =
    trimmedPara === rawPara ? source : `${prefix}${trimmedPara}`

  if (!trimmedPara.trim()) {
    return { sourceText, healedText: sourceText, sourceLen: sourceText.length }
  }

  let healedPara = trimmedPara

  const linkSuffix = pendingLinkCloser(healedPara)
  if (linkSuffix) healedPara += linkSuffix

  const openTicks = findOpenCodeSpanTicks(healedPara)
  if (openTicks > 0) {
    let trailingTicks = 0
    while (
      trailingTicks < healedPara.length &&
      healedPara[healedPara.length - 1 - trailingTicks] === '`'
    ) {
      trailingTicks++
    }
    const needed =
      trailingTicks > 0 && trailingTicks < openTicks
        ? openTicks - trailingTicks
        : openTicks
    healedPara += '`'.repeat(needed)
  }

  const emphasisSuffix = computeEmphasisAndStrikeClosers(healedPara)
  if (emphasisSuffix) {
    const wsMatch = TRAILING_WS_RE.exec(healedPara)
    if (wsMatch) {
      const ws = wsMatch[0]
      healedPara = `${healedPara.slice(0, -ws.length)}${emphasisSuffix}${ws}`
    } else {
      healedPara += emphasisSuffix
    }
  }

  return {
    sourceText,
    healedText:
      healedPara === trimmedPara ? sourceText : `${prefix}${healedPara}`,
    sourceLen: sourceText.length,
  }
}

/**
 * Returns the normalized `http://` or `https://` URL when an inline code span
 * contains strictly a single valid web URL, otherwise `null`.
 */
export function parseInlineCodeUrl(raw: string): string | null {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.length > 2048 ||
    /\s/.test(trimmed) ||
    CONTROL_CHAR_RE.test(trimmed) ||
    !/^https?:\/\//i.test(trimmed)
  ) {
    return null
  }
  if (!URL.canParse(trimmed)) return null
  const url = new URL(trimmed)
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (!url.hostname) return null
  return url.href
}

/** Escapes a single CSV field per RFC 4180. */
export function escapeCsvCell(value: string): string {
  if (
    value.includes(',') ||
    value.includes('"') ||
    value.includes('\n') ||
    value.includes('\r')
  ) {
    return `"${value.replaceAll('"', '""')}"`
  }
  return value
}

/** Serializes tabular rows into an RFC 4180 CSV string with CRLF line endings. */
export function rowsToRfc4180Csv(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return ''
  return `${rows.map((row) => row.map(escapeCsvCell).join(',')).join('\r\n')}\r\n`
}
