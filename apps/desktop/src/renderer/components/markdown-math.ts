/**
 * Currency-safe inline math shielding and single-line percent resilience for
 * offline MIT KaTeX rendering (`remark-math` + `rehype-katex`).
 */

import type rehypeKatex from 'rehype-katex'

const PUA_START = 0xe000
const PUA_END = 0xf8ff

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/
const MATH_FENCE_LINE_RE = /^ {0,3}\$\$[ \t]*$/

type RehypeKatexOptions = NonNullable<Parameters<typeof rehypeKatex>[0]>

/**
 * KaTeX rendering options for `rehype-katex`.
 * Sets `strict: false` and `throwOnError: false` so malformed or non-ASCII TeX
 * degrades cleanly in Vela's accent ink without crashing rendering.
 */
export const KATEX_OPTIONS = {
  strict: false,
  throwOnError: false,
  errorColor: 'var(--vela-accent-ink)',
} as RehypeKatexOptions

function isAsciiDigit(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return code >= 48 && code <= 57
}

function isAsciiLetter(ch: string | undefined): boolean {
  if (!ch) return false
  const code = ch.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isAsciiAlphaNum(ch: string | undefined): boolean {
  return isAsciiLetter(ch) || isAsciiDigit(ch)
}

function isWhitespace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

function isEscaped(text: string, index: number): boolean {
  let backslashes = 0
  let i = index - 1
  while (i >= 0 && text[i] === '\\') {
    backslashes++
    i--
  }
  return (backslashes & 1) === 1
}

function pickUnusedSentinel(text: string): string {
  for (let code = PUA_START; code <= PUA_END; code++) {
    const candidate = String.fromCharCode(code)
    if (!text.includes(candidate)) return candidate
  }
  return '\uF8FF'
}

function findInlineCodeEnd(text: string, start: number): number {
  let ticks = 0
  while (start + ticks < text.length && text[start + ticks] === '`') ticks++
  let i = start + ticks
  while (i < text.length) {
    if (text[i] === '`') {
      let run = 0
      while (i + run < text.length && text[i + run] === '`') run++
      if (run === ticks) return i + run
      i += run
      continue
    }
    i++
  }
  return -1
}

function findDoubleDollarClose(text: string, start: number): number {
  let i = start + 2
  while (i + 1 < text.length) {
    if (text[i] === '\\') {
      i += 2
      continue
    }
    if (text[i] === '$' && text[i + 1] === '$') {
      return i + 2
    }
    i++
  }
  return -1
}

/**
 * Scans forward from an opening single `$` at `start` to find a valid,
 * currency-safe closing single `$` within the same paragraph.
 * Returns the closing `$` index, or `-1` when the opener is plain text/currency.
 */
function findSafeInlineMathClose(text: string, start: number): number {
  if (isAsciiAlphaNum(text[start - 1])) return -1
  if (start + 1 >= text.length || isWhitespace(text[start + 1])) return -1

  let i = start + 1
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '\n') {
      let next = i + 1
      while (
        next < text.length &&
        (text[next] === ' ' || text[next] === '\t' || text[next] === '\r')
      ) {
        next++
      }
      if (next < text.length && text[next] === '\n') return -1
      i++
      continue
    }
    if (ch === '`') {
      const codeEnd = findInlineCodeEnd(text, i)
      if (codeEnd !== -1) return -1
      i++
      continue
    }
    if (ch === '$') {
      // Valid inline TeX never contains an unescaped `$`, so if the first
      // unescaped `$` is `$$` or fails closing boundary checks, reject this opener
      // immediately so a later `$x$` on the same line can still match.
      if (text[i + 1] === '$') return -1
      const prev = text[i - 1]
      const next = text[i + 1]
      if (isWhitespace(prev) || isAsciiDigit(next)) return -1
      if (
        (prev === '/' || prev === ':' || prev === '=' || prev === '@') &&
        isAsciiLetter(next)
      ) {
        return -1
      }
      if (
        (prev === '(' || prev === '[') &&
        (i - 2 <= start || isWhitespace(text[i - 2]))
      ) {
        return -1
      }
      return i
    }
    i++
  }
  return -1
}

/**
 * Replaces non-math single `$` characters (currency like `$5`, `$100 USD`,
 * `$5 to $10`, `$5/$10`, `$5-$10`, shell env vars like `$HOME and $PATH`, and
 * dangling prose `$`) with a 1-code-unit sentinel while keeping all valid
 * `$$...$$` and currency-safe `$...$` math intact and preserving exact UTF-16
 * source offsets for `data-source`, streaming ink slices, and code handoff keys.
 */
export function shieldNonMathDollars(text: string): {
  text: string
  sentinel: string | null
} {
  if (!text.includes('$')) return { text, sentinel: null }

  const shieldPositions: number[] = []
  let fence: { char: '`' | '~'; len: number } | null = null
  let lineStart = 0
  let atLineStart = true

  while (lineStart < text.length) {
    const nl = text.indexOf('\n', lineStart)
    const lineEnd = nl === -1 ? text.length : nl
    const contentEnd =
      lineEnd > lineStart && text[lineEnd - 1] === '\r' ? lineEnd - 1 : lineEnd
    const line = text.slice(lineStart, contentEnd)

    if (atLineStart && fence) {
      const close = FENCE_CLOSE_RE.exec(line)
      if (
        close &&
        close[1]![0] === fence.char &&
        close[1]!.length >= fence.len
      ) {
        fence = null
      }
      lineStart = nl === -1 ? text.length : nl + 1
      atLineStart = true
      continue
    }

    if (atLineStart) {
      const open = FENCE_OPEN_RE.exec(line)
      if (open) {
        const marker = open[1]!
        const info = open[2] ?? ''
        if (marker[0] !== '`' || !info.includes('`')) {
          fence = { char: marker[0] as '`' | '~', len: marker.length }
          lineStart = nl === -1 ? text.length : nl + 1
          atLineStart = true
          continue
        }
      }
    }

    let i = lineStart
    while (i < lineEnd) {
      const ch = text[i]!
      if (ch === '\\') {
        i += 2
        continue
      }
      if (ch === '`') {
        const codeEnd = findInlineCodeEnd(text, i)
        if (codeEnd !== -1) {
          i = codeEnd
          continue
        }
        i++
        continue
      }
      if (ch === '$') {
        if (text[i + 1] === '$') {
          const close = findDoubleDollarClose(text, i)
          if (close === -1) {
            if (atLineStart && MATH_FENCE_LINE_RE.test(line)) {
              i = text.length
              break
            }
            i += 2
            continue
          }
          i = close
          continue
        }
        const close = findSafeInlineMathClose(text, i)
        if (close !== -1) {
          i = close + 1
          continue
        }
        shieldPositions.push(i)
      }
      i++
    }

    if (i > lineEnd) {
      // A multiline inline code span or `$$...$$` block crossed past `lineEnd`.
      lineStart = i
      atLineStart = i === 0 || text[i - 1] === '\n'
      continue
    }
    lineStart = nl === -1 ? text.length : nl + 1
    atLineStart = true
  }

  if (shieldPositions.length === 0) return { text, sentinel: null }

  const sentinel = pickUnusedSentinel(text)
  const parts: string[] = []
  let cursor = 0
  for (const pos of shieldPositions) {
    parts.push(text.slice(cursor, pos), sentinel)
    cursor = pos + 1
  }
  parts.push(text.slice(cursor))
  return { text: parts.join(''), sentinel }
}

/**
 * Escapes unescaped `%` characters inside single-line formulas (e.g. `$50%$`,
 * `$p = 5% \times n$`) so KaTeX renders a literal percent sign instead of
 * treating `%` as a comment that swallows the rest of the formula.
 * Multiline formulas preserve `%` as standard LaTeX line comments.
 */
export function escapeSingleLineMathPercent(tex: string): string {
  if (!tex.includes('%') || tex.includes('\n')) return tex
  let out = ''
  let cursor = 0
  for (let i = 0; i < tex.length; i++) {
    if (tex[i] === '%' && !isEscaped(tex, i)) {
      out += `${tex.slice(cursor, i)}\\%`
      cursor = i + 1
    }
  }
  return cursor === 0 ? tex : out + tex.slice(cursor)
}

interface MdastNode {
  type: string
  value?: string
  url?: string
  alt?: string | null
  title?: string | null
  meta?: string | null
  children?: MdastNode[]
  position?: {
    start?: { offset?: number }
    end?: { offset?: number }
  }
  data?: {
    hName?: string
    hProperties?: Record<string, unknown>
    hChildren?: Array<{
      type: string
      tagName?: string
      properties?: Record<string, unknown>
      value?: string
      children?: Array<{ type: string; value?: string }>
    }>
  }
}

function updateMathNodeValue(node: MdastNode, nextValue: string): void {
  node.value = nextValue
  const hChildren = node.data?.hChildren
  if (!hChildren || hChildren.length === 0) return
  if (node.type === 'math') {
    const code = hChildren[0]
    if (code?.type === 'element' && code.tagName === 'code') {
      code.children = [{ type: 'text', value: nextValue }]
    }
  } else if (node.type === 'inlineMath') {
    node.data!.hChildren = [{ type: 'text', value: nextValue }]
  }
}

function isStandaloneDoubleDollarMath(
  node: MdastNode,
  sourceText: string,
): boolean {
  if (node.type !== 'inlineMath') return false
  const start = node.position?.start?.offset
  const end = node.position?.end?.offset
  if (start === undefined || end === undefined || end - start < 5) return false
  const raw = sourceText.slice(start, end)
  return raw.startsWith('$$') && raw.endsWith('$$')
}

/**
 * Remark plugin that restores shielded non-math currency `$` sentinels, escapes
 * unescaped `%` in single-line formulas, and promotes standalone single-line
 * `$$...$$` paragraphs to KaTeX display math blocks.
 */
export function createRemarkMathResilience(
  sentinel: string | null,
  sourceText: string,
) {
  return () => (tree: MdastNode) => {
    const restore = (value: string) =>
      sentinel && value.includes(sentinel)
        ? value.replaceAll(sentinel, '$')
        : value

    const visit = (node: MdastNode) => {
      if (node.type === 'math' || node.type === 'inlineMath') {
        const raw = restore(node.value ?? '')
        const escaped = escapeSingleLineMathPercent(raw)
        if (escaped !== node.value) {
          updateMathNodeValue(node, escaped)
        }
        return
      }

      if (typeof node.value === 'string' && sentinel) {
        node.value = restore(node.value)
      }
      if (typeof node.url === 'string' && sentinel) {
        node.url = restore(node.url)
      }
      if (typeof node.alt === 'string' && sentinel) {
        node.alt = restore(node.alt)
      }
      if (typeof node.title === 'string' && sentinel) {
        node.title = restore(node.title)
      }
      if (typeof node.meta === 'string' && sentinel) {
        node.meta = restore(node.meta)
      }

      if (!node.children) return
      for (let i = 0; i < node.children.length; i++) {
        const child = node.children[i]!
        if (
          child.type === 'paragraph' &&
          child.children?.length === 1 &&
          isStandaloneDoubleDollarMath(child.children[0]!, sourceText)
        ) {
          const mathChild = child.children[0]!
          const value = escapeSingleLineMathPercent(
            restore(mathChild.value ?? ''),
          )
          node.children[i] = {
            type: 'math',
            value,
            position: child.position,
            data: {
              hName: 'pre',
              hChildren: [
                {
                  type: 'element',
                  tagName: 'code',
                  properties: {
                    className: ['language-math', 'math-display'],
                  },
                  children: [{ type: 'text', value }],
                },
              ],
            },
          }
          continue
        }
        visit(child)
      }
    }

    visit(tree)
  }
}
