/**
 * Inline `{expr}` parsing, expression validation, fenced-code/inline-code
 * skipping, and streaming tail healing for full-message Vela MDX Markdown.
 */

import { scanJsBalanced } from './jsx-lex.ts'

export type MdxTextPart =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'expr'; readonly code: string }

export type ActiveFence = {
  readonly char: '`' | '~'
  readonly len: number
}

const MAX_HOLD_EXPR_CHARS = 600

const STATEMENT_START_KEYWORDS = new Set([
  'const',
  'let',
  'var',
  'function',
  'if',
  'for',
  'while',
  'return',
  'class',
  'switch',
  'try',
  'throw',
  'import',
  'export',
  'do',
  'with',
  'debugger',
])

const PREFIX_EXPR_KEYWORDS = new Set(['typeof', 'void', 'delete', 'new'])

const BINARY_EXPR_KEYWORDS = new Set(['in', 'instanceof', 'as'])

const JS_NUMBER_RE =
  /^(?:0[xX][0-9a-fA-F](?:_?[0-9a-fA-F])*n?|0[oO][0-7](?:_?[0-7])*n?|0[bB][01](?:_?[01])*n?|(?:0|[1-9](?:_?[0-9])*)(?:n|\.(?:[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)?)/

export function isIdentChar(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch)
}

/**
 * Matches an opening or closing CommonMark fenced code delimiter (` ``` ` or
 * `~~~`) at `lineStart`. Returns null when the line is not a fence line.
 */
export function matchFenceLine(
  source: string,
  lineStart: number,
  activeFence: ActiveFence | null,
): (ActiveFence & { readonly lineEnd: number }) | null {
  const len = source.length
  let i = lineStart
  while (i < len && (source[i] === ' ' || source[i] === '\t')) i++
  const ch = source[i]
  if (ch !== '`' && ch !== '~') return null
  let count = 0
  while (i + count < len && source[i + count] === ch) count++
  if (count < 3) return null

  let lineEnd = i + count
  while (lineEnd < len && source[lineEnd] !== '\n') lineEnd++
  const rest = source.slice(i + count, lineEnd).replace(/\r$/, '')

  if (activeFence) {
    if (ch !== activeFence.char || count < activeFence.len) return null
    if (rest.trim().length > 0) return null
    return { char: ch, len: count, lineEnd }
  }

  // CommonMark: backtick fence info strings may not contain backticks.
  if (ch === '`' && rest.includes('`')) return null
  return { char: ch, len: count, lineEnd }
}

/**
 * Skips over an inline backtick code span starting at `pos`.
 * Unclosed streaming spans stop at a blank line (`\n\n`) or EOF.
 */
export function skipInlineCodeSpan(source: string, pos: number): number {
  const len = source.length
  let ticks = 0
  while (pos + ticks < len && source[pos + ticks] === '`') ticks++
  let i = pos + ticks
  while (i < len) {
    if (source[i] === '`') {
      let run = 0
      while (i + run < len && source[i + run] === '`') run++
      if (run === ticks) return i + run
      i += run
      continue
    }
    if (source[i] === '\n' && i + 1 < len && source[i + 1] === '\n') {
      return i
    }
    i++
  }
  return len
}

type ExprTokKind = 'val' | 'prefix' | 'op' | 'open' | 'close' | 'dot'

type DelimFrame = {
  readonly kind: 'root' | '(' | '[' | '{' | 'tpl'
  ternary: number
  readonly isCall?: boolean
}

/**
 * Validates that the inner text of `{...}` in Markdown is a single JS
 * expression rather than literal JSON (`{"ok": true}`), statements (`{a; b}`),
 * set notation (`{1, 2, 3}`), units (`{500ms}`), or plain prose (`{hello world}`).
 */
function isValidInlineExpression(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || /\r?\n[ \t]*\r?\n/.test(trimmed)) return false

  const delimStack: DelimFrame[] = [{ kind: 'root', ternary: 0 }]
  let prevKind: ExprTokKind | null = null
  let tokenCount = 0
  const len = trimmed.length

  const topDelim = () => delimStack[delimStack.length - 1]!
  const inBraceScope = () => delimStack.some((f) => f.kind === '{')

  const skipTemplateLiteral = (idx: number): number => {
    let i = idx + 1
    while (i < len) {
      const c = trimmed[i]!
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === '$' && i + 1 < len && trimmed[i + 1] === '{') {
        delimStack.push({ kind: 'tpl', ternary: 0 })
        return i + 1
      }
      if (c === '`') return i
      i++
    }
    return -1
  }

  for (let i = 0; i < len; i++) {
    const ch = trimmed[i]!
    const next = i + 1 < len ? trimmed[i + 1]! : ''

    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') continue
    if (ch === '/' && next === '/') {
      while (i < len && trimmed[i] !== '\n') i++
      continue
    }
    if (ch === '/' && next === '*') {
      const end = trimmed.indexOf('*/', i + 2)
      if (end < 0) return false
      i = end + 1
      continue
    }

    const atTop = delimStack.length === 1

    if (ch === '"' || ch === "'") {
      if (prevKind === 'val' || prevKind === 'close' || prevKind === 'dot') {
        return false
      }
      let j = i + 1
      while (j < len && trimmed[j] !== ch) j += trimmed[j] === '\\' ? 2 : 1
      if (j >= len) return false
      i = j
      prevKind = 'val'
      tokenCount++
      continue
    }

    if (ch === '`') {
      if (prevKind === 'close' || prevKind === 'dot') return false
      const end = skipTemplateLiteral(i)
      if (end < 0) return false
      i = end
      prevKind = trimmed[end] === '`' ? 'val' : 'open'
      tokenCount++
      continue
    }

    if (ch >= '0' && ch <= '9') {
      if (prevKind === 'val' || prevKind === 'close' || prevKind === 'dot') {
        return false
      }
      const match = JS_NUMBER_RE.exec(trimmed.slice(i))
      if (!match) return false
      const end = i + match[0].length
      if (end < len && (isIdentChar(trimmed[end]!) || trimmed[end] === '.')) {
        return false
      }
      i = end - 1
      prevKind = 'val'
      tokenCount++
      continue
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1
      while (end < len && isIdentChar(trimmed[end]!)) end++
      const word = trimmed.slice(i, end)
      i = end - 1
      if (tokenCount === 0 && STATEMENT_START_KEYWORDS.has(word)) return false
      if (prevKind === 'dot') {
        prevKind = 'val'
      } else if (
        PREFIX_EXPR_KEYWORDS.has(word) ||
        (inBraceScope() && STATEMENT_START_KEYWORDS.has(word))
      ) {
        if (prevKind === 'val' || prevKind === 'close') return false
        prevKind = 'prefix'
      } else if (BINARY_EXPR_KEYWORDS.has(word)) {
        if (prevKind !== 'val' && prevKind !== 'close') return false
        prevKind = 'op'
      } else {
        if (prevKind === 'val' || prevKind === 'close') return false
        prevKind = 'val'
      }
      tokenCount++
      continue
    }

    if (ch === '(' || ch === '[' || ch === '{') {
      if (prevKind === 'dot') return false
      if (
        ch === '{' &&
        !inBraceScope() &&
        (prevKind === 'val' || prevKind === 'close')
      ) {
        return false
      }
      delimStack.push({
        kind: ch,
        ternary: 0,
        ...(ch === '('
          ? { isCall: prevKind === 'val' || prevKind === 'close' }
          : {}),
      })
      prevKind = 'open'
      tokenCount++
      continue
    }

    if (ch === ')' || ch === ']' || ch === '}') {
      const frame = topDelim()
      if (frame.ternary !== 0) return false
      if (ch === ')') {
        if (frame.kind !== '(') return false
        if (prevKind === 'open' && !frame.isCall) {
          // Empty `()` is only valid as arrow params `() => ...`.
          let look = i + 1
          while (look < len && /\s/.test(trimmed[look]!)) look++
          if (trimmed.slice(look, look + 2) !== '=>') return false
        }
        delimStack.pop()
      } else if (ch === ']') {
        if (frame.kind !== '[') return false
        delimStack.pop()
      } else {
        if (frame.kind !== '{' && frame.kind !== 'tpl') return false
        delimStack.pop()
        if (frame.kind === 'tpl') {
          const end = skipTemplateLiteral(i)
          if (end < 0) return false
          i = end
          prevKind = trimmed[end] === '`' ? 'val' : 'open'
          tokenCount++
          continue
        }
      }
      prevKind = 'close'
      tokenCount++
      continue
    }

    if (atTop && (ch === ',' || ch === ';')) return false

    if (ch === '.' || (ch === '?' && next === '.')) {
      if (ch === '?' && next === '.') i++
      if (prevKind !== 'val' && prevKind !== 'close') return false
      prevKind = 'dot'
      tokenCount++
      continue
    }

    if (ch === '?' && next !== '?') {
      if (prevKind !== 'val' && prevKind !== 'close') return false
      topDelim().ternary++
      prevKind = 'op'
      tokenCount++
      continue
    }
    if (ch === ':') {
      if (prevKind !== 'val' && prevKind !== 'close') return false
      const frame = topDelim()
      if (frame.ternary > 0) {
        frame.ternary--
      } else if (frame.kind !== '{') {
        return false
      }
      prevKind = 'op'
      tokenCount++
      continue
    }

    const three = trimmed.slice(i, i + 3)
    const two = trimmed.slice(i, i + 2)
    if (
      three === '===' ||
      three === '!==' ||
      three === '>>>' ||
      three === '...'
    ) {
      if (three !== '...' && prevKind !== 'val' && prevKind !== 'close') {
        return false
      }
      i += 2
      prevKind = three === '...' ? 'prefix' : 'op'
      tokenCount++
      continue
    }
    if (
      two === '==' ||
      two === '!=' ||
      two === '<=' ||
      two === '>=' ||
      two === '&&' ||
      two === '||' ||
      two === '??' ||
      two === '=>' ||
      two === '**' ||
      two === '<<' ||
      two === '>>'
    ) {
      if (prevKind !== 'val' && prevKind !== 'close') return false
      i++
      prevKind = 'op'
      tokenCount++
      continue
    }

    if (atTop && ch === '=') return false

    if (ch === '!' || ch === '~' || ch === '+' || ch === '-') {
      prevKind =
        prevKind === null ||
        prevKind === 'op' ||
        prevKind === 'open' ||
        prevKind === 'prefix'
          ? 'prefix'
          : 'op'
      tokenCount++
      continue
    }
    if (
      ch === '*' ||
      ch === '/' ||
      ch === '%' ||
      ch === '<' ||
      ch === '>' ||
      ch === '&' ||
      ch === '|' ||
      ch === '^' ||
      ch === ',' ||
      ch === '='
    ) {
      if (prevKind !== 'val' && prevKind !== 'close') return false
      prevKind = 'op'
      tokenCount++
      continue
    }

    return false
  }

  return (
    delimStack.length === 1 &&
    delimStack[0]!.ternary === 0 &&
    tokenCount > 0 &&
    (prevKind === 'val' || prevKind === 'close')
  )
}

function appendTailSuffix(parts: MdxTextPart[], suffix: string): void {
  const last = parts[parts.length - 1]
  if (last?.kind === 'text') {
    parts[parts.length - 1] = { kind: 'text', value: `${last.value}${suffix}` }
  } else {
    parts.push({ kind: 'text', value: suffix })
  }
}

function healStreamingMarkdownTail(
  parts: MdxTextPart[],
  healFences = true,
): void {
  if (parts.length === 0) return

  const fullText = parts
    .map((p) => (p.kind === 'text' ? p.value : 'x'))
    .join('')
  if (fullText.length === 0) return

  let activeFence: ActiveFence | null = null
  let lineStart = 0
  while (lineStart < fullText.length) {
    let lineEnd = fullText.indexOf('\n', lineStart)
    if (lineEnd < 0) lineEnd = fullText.length
    const fence = matchFenceLine(fullText, lineStart, activeFence)
    if (fence) {
      activeFence = activeFence ? null : { char: fence.char, len: fence.len }
    }
    lineStart = lineEnd + 1
  }
  if (activeFence) {
    if (healFences) {
      const close = activeFence.char.repeat(activeFence.len)
      appendTailSuffix(parts, fullText.endsWith('\n') ? close : `\n${close}`)
    }
    return
  }

  const lastNl = fullText.lastIndexOf('\n')
  const tailLine = fullText.slice(lastNl + 1)
  if (!healFences && /^ {0,3}(?:`{1,2}|~{1,2})\r?$/.test(tailLine)) {
    return
  }
  let openTicks = 0
  for (let i = 0; i < tailLine.length; i++) {
    if (tailLine[i] === '`') {
      let run = 0
      while (i + run < tailLine.length && tailLine[i + run] === '`') run++
      if (openTicks === 0) openTicks = run
      else if (run === openTicks) openTicks = 0
      i += run - 1
    }
  }
  if (openTicks > 0) {
    appendTailSuffix(parts, '`'.repeat(openTicks))
    return
  }

  let boldCount = 0
  let lastBoldEnd = -1
  for (let i = 0; i < tailLine.length; i++) {
    if (tailLine[i] === '`') {
      i = skipInlineCodeSpan(tailLine, i) - 1
      continue
    }
    if (
      tailLine[i] === '*' &&
      tailLine[i + 1] === '*' &&
      tailLine[i - 1] !== '\\'
    ) {
      boldCount++
      lastBoldEnd = i + 2
      i++
    }
  }
  if (boldCount % 2 === 1) {
    const afterBold = tailLine.slice(lastBoldEnd)
    const last = parts[parts.length - 1]!
    if (afterBold.trim().length === 0) {
      if (last.kind === 'text' && last.value.endsWith('**')) {
        const trimmed = last.value.slice(0, -2)
        if (trimmed.length === 0) parts.pop()
        else parts[parts.length - 1] = { kind: 'text', value: trimmed }
      }
      return
    }
    if (last.kind !== 'text') {
      parts.push({ kind: 'text', value: '**' })
      return
    }
    const wsMatch = /[ \t]+$/.exec(last.value)
    const trailingWs = wsMatch ? wsMatch[0] : ''
    const core = trailingWs
      ? last.value.slice(0, -trailingWs.length)
      : last.value
    const closeStars = core.endsWith('*') && !core.endsWith('\\*') ? '*' : '**'
    parts[parts.length - 1] = {
      kind: 'text',
      value: `${core}${closeStars}${trailingWs}`,
    }
  }
}

export type ParseMarkdownPartsOptions = {
  /** Treat `/path/{id}` route placeholders (immediately preceded by `/`) as literal text. */
  readonly skipSlashPrefixed?: boolean
  /** Only heal unclosed `**` / backticks when an expression or holdback actually modified this block. */
  readonly healOnlyWhenModified?: boolean
  /** Whether tail healing should auto-close open CommonMark code fences (default `true`). */
  readonly healFences?: boolean
}

/**
 * Splits a Markdown block into alternating static text and validated `{expr}`
 * chunks, skipping fenced code blocks and inline backtick code spans.
 */
export function parseMarkdownParts(
  markdown: string,
  isStreamingTail: boolean,
  options?: ParseMarkdownPartsOptions,
): {
  readonly parts: readonly MdxTextPart[]
  readonly hasExpr: boolean
  readonly heldTail: boolean
} {
  const skipSlashPrefixed = options?.skipSlashPrefixed === true
  const healOnlyWhenModified = options?.healOnlyWhenModified === true
  const parts: MdxTextPart[] = []
  let hasExpr = false
  let heldTail = false
  let textStart = 0
  let activeFence: ActiveFence | null = null
  let lineStart = 0
  const len = markdown.length

  const pushText = (slice: string) => {
    if (slice.length === 0) return
    const prev = parts[parts.length - 1]
    if (prev?.kind === 'text') {
      parts[parts.length - 1] = { kind: 'text', value: prev.value + slice }
    } else {
      parts.push({ kind: 'text', value: slice })
    }
  }

  while (lineStart < len) {
    let lineEnd = markdown.indexOf('\n', lineStart)
    let nextLineStart = lineEnd < 0 ? len : lineEnd + 1
    if (lineEnd < 0) lineEnd = len

    const fence = matchFenceLine(markdown, lineStart, activeFence)
    if (fence) {
      activeFence = activeFence ? null : { char: fence.char, len: fence.len }
      lineStart = nextLineStart
      continue
    }

    if (!activeFence) {
      const syncLineBounds = (pos: number) => {
        if (pos <= lineEnd) return
        const nl = markdown.indexOf('\n', pos)
        lineEnd = nl < 0 ? len : nl
        nextLineStart = nl < 0 ? len : nl + 1
      }

      let i = lineStart
      while (i < lineEnd) {
        const ch = markdown[i]!
        if (ch === '`') {
          i = skipInlineCodeSpan(markdown, i)
          syncLineBounds(i)
          continue
        }
        if (ch === '\\' && i + 1 < lineEnd && markdown[i + 1] === '{') {
          i += 2
          continue
        }
        if (ch === '{') {
          if (skipSlashPrefixed && i > 0 && markdown[i - 1] === '/') {
            i++
            continue
          }
          const closeIdx = scanJsBalanced(markdown, i + 1, {
            initialBraceDepth: 1,
          })
          if (closeIdx < 0) {
            if (
              isStreamingTail &&
              len - i <= MAX_HOLD_EXPR_CHARS &&
              !/\r?\n[ \t]*\r?\n/.test(markdown.slice(i))
            ) {
              pushText(markdown.slice(textStart, i))
              heldTail = true
              textStart = len
              nextLineStart = len
              break
            }
            i++
            continue
          }
          const inner = markdown.slice(i + 1, closeIdx)
          if (isValidInlineExpression(inner)) {
            pushText(markdown.slice(textStart, i))
            parts.push({ kind: 'expr', code: inner.trim() })
            hasExpr = true
            textStart = closeIdx + 1
          }
          i = closeIdx + 1
          syncLineBounds(i)
          continue
        }
        i++
      }
    }

    lineStart = nextLineStart
  }

  if (textStart < len) pushText(markdown.slice(textStart, len))

  if (
    isStreamingTail &&
    parts.length > 0 &&
    (!healOnlyWhenModified || hasExpr || heldTail)
  ) {
    healStreamingMarkdownTail(parts, options?.healFences !== false)
  }

  return { parts, hasExpr, heldTail }
}
