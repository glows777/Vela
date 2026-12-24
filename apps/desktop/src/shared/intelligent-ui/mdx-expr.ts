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

const PREFIX_EXPR_KEYWORDS = new Set([
  'typeof',
  'void',
  'delete',
  'new',
  'await',
])

const BINARY_EXPR_KEYWORDS = new Set(['in', 'instanceof', 'as'])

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

/**
 * Validates that the inner text of `{...}` in Markdown is a single JS
 * expression rather than literal JSON (`{"ok": true}`), statements (`{a; b}`),
 * set notation (`{1, 2, 3}`), or plain prose (`{hello world}`).
 */
function isValidInlineExpression(raw: string): boolean {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || /\r?\n[ \t]*\r?\n/.test(trimmed)) return false

  let paren = 0
  let bracket = 0
  let brace = 0
  let ternary = 0
  const parenIsCall: boolean[] = []
  const templateBraceDepths: number[] = []
  let prevKind: ExprTokKind | null = null
  let tokenCount = 0
  const len = trimmed.length

  const skipTemplateLiteral = (idx: number): number => {
    let i = idx + 1
    while (i < len) {
      const c = trimmed[i]!
      if (c === '\\') {
        i += 2
        continue
      }
      if (c === '$' && i + 1 < len && trimmed[i + 1] === '{') {
        templateBraceDepths.push(brace)
        brace++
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

    const atTop = paren === 0 && bracket === 0 && brace === 0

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
      let end = i + 1
      let sawDot = false
      while (end < len) {
        const c = trimmed[end]!
        if (c === '.') {
          if (sawDot) break
          sawDot = true
          end++
        } else if (/[0-9a-zA-Z_]/.test(c)) {
          end++
        } else {
          break
        }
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
        (brace > 0 && STATEMENT_START_KEYWORDS.has(word))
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
        brace === 0 &&
        (prevKind === 'val' || prevKind === 'close')
      ) {
        return false
      }
      if (ch === '(') {
        parenIsCall.push(prevKind === 'val' || prevKind === 'close')
        paren++
      } else if (ch === '[') bracket++
      else brace++
      prevKind = 'open'
      tokenCount++
      continue
    }

    if (ch === ')' || ch === ']' || ch === '}') {
      if (ch === ')') {
        const wasCall = parenIsCall.pop() === true
        if (prevKind === 'open' && !wasCall) {
          // Empty `()` is only valid as arrow params `() => ...`.
          let look = i + 1
          while (look < len && /\s/.test(trimmed[look]!)) look++
          if (trimmed.slice(look, look + 2) !== '=>') return false
        }
        paren--
      } else if (ch === ']') bracket--
      else {
        brace--
        if (
          templateBraceDepths.length > 0 &&
          templateBraceDepths[templateBraceDepths.length - 1] === brace
        ) {
          templateBraceDepths.pop()
          const end = skipTemplateLiteral(i)
          if (end < 0) return false
          i = end
          prevKind = trimmed[end] === '`' ? 'val' : 'open'
          tokenCount++
          continue
        }
      }
      if (paren < 0 || bracket < 0 || brace < 0) return false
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
      if (atTop) ternary++
      prevKind = 'op'
      tokenCount++
      continue
    }
    if (ch === ':') {
      if (prevKind !== 'val' && prevKind !== 'close') return false
      if (atTop) {
        if (ternary <= 0) return false
        ternary--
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
      if (two !== '=>' && (prevKind === null || prevKind === 'op')) return false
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
    paren === 0 &&
    bracket === 0 &&
    brace === 0 &&
    ternary === 0 &&
    templateBraceDepths.length === 0 &&
    tokenCount > 0 &&
    (prevKind === 'val' || prevKind === 'close')
  )
}

function healStreamingMarkdownTail(parts: MdxTextPart[]): void {
  if (parts.length === 0) return
  const last = parts[parts.length - 1]!
  if (last.kind !== 'text' || last.value.length === 0) return

  const fullText = parts
    .map((p) => (p.kind === 'text' ? p.value : 'x'))
    .join('')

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
    const close = activeFence.char.repeat(activeFence.len)
    const healed = last.value.endsWith('\n')
      ? `${last.value}${close}`
      : `${last.value}\n${close}`
    parts[parts.length - 1] = { kind: 'text', value: healed }
    return
  }

  const lastNl = fullText.lastIndexOf('\n')
  const tailLine = fullText.slice(lastNl + 1)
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
    parts[parts.length - 1] = {
      kind: 'text',
      value: `${last.value}${'`'.repeat(openTicks)}`,
    }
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
    if (afterBold.trim().length === 0 && last.value.endsWith('**')) {
      const trimmed = last.value.slice(0, -2)
      if (trimmed.length === 0) parts.pop()
      else parts[parts.length - 1] = { kind: 'text', value: trimmed }
    } else {
      parts[parts.length - 1] = { kind: 'text', value: `${last.value}**` }
    }
  }
}

/**
 * Splits a Markdown block into alternating static text and validated `{expr}`
 * chunks, skipping fenced code blocks and inline backtick code spans.
 */
export function parseMarkdownParts(
  markdown: string,
  isStreamingTail: boolean,
): { readonly parts: readonly MdxTextPart[]; readonly hasExpr: boolean } {
  const parts: MdxTextPart[] = []
  let hasExpr = false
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
    const nextLineStart = lineEnd < 0 ? len : lineEnd + 1
    if (lineEnd < 0) lineEnd = len

    const fence = matchFenceLine(markdown, lineStart, activeFence)
    if (fence) {
      activeFence = activeFence ? null : { char: fence.char, len: fence.len }
      lineStart = nextLineStart
      continue
    }

    if (!activeFence) {
      let i = lineStart
      while (i < lineEnd) {
        const ch = markdown[i]!
        if (ch === '`') {
          i = skipInlineCodeSpan(markdown, i)
          continue
        }
        if (ch === '\\' && i + 1 < lineEnd && markdown[i + 1] === '{') {
          i += 2
          continue
        }
        if (ch === '{') {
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
              textStart = len
              lineStart = len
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
            i = closeIdx + 1
            if (i > lineEnd) {
              const nextNl = markdown.indexOf('\n', i)
              lineStart = nextNl < 0 ? len : nextNl + 1
              break
            }
            continue
          }
          i = closeIdx + 1
          continue
        }
        i++
      }
      if (lineStart >= len) break
      if (i > lineEnd) continue
    }

    lineStart = nextLineStart
  }

  if (textStart < len) pushText(markdown.slice(textStart, len))

  if (isStreamingTail && parts.length > 0) {
    healStreamingMarkdownTail(parts)
  }

  return { parts, hasExpr }
}
