/**
 * Line-level incremental syntax tokenization cache for streaming fenced code blocks.
 * Reuses already-tokenized unchanged prefix lines before the last clean newline boundary
 * and tokenizes only the growing tail, producing output 100% identical to `tokenizeCode`.
 */

import {
  normalizeCodeLanguage,
  type SyntaxToken,
  tokenizeCode,
} from './code-highlight.ts'

const MAX_HIGHLIGHT_CHARS = 100_000
const LINE_ORIENTED_LANGS = new Set([
  'yaml',
  'yml',
  'md',
  'markdown',
  'diff',
  'patch',
])
const HTML_LANGS = new Set(['html', 'htm', 'xml', 'svg'])

export type IncrementalTokenState = {
  code: string
  language: string
  tokens: readonly SyntaxToken[]
  reusedTokens: number
}

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length)
  let i = 0
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++
  return i
}

function htmlOutsideTagBefore(
  tokens: readonly SyntaxToken[],
  index: number,
): boolean {
  for (let i = index - 1; i >= 0; i--) {
    const tok = tokens[i]!
    if (tok.kind === 'plain') continue
    if (tok.kind === 'op' && (tok.text === '>' || tok.text === '/>')) {
      return true
    }
    if (tok.kind === 'cm' && tok.text.endsWith('-->')) return true
    if (tok.kind === 'kw' && tok.text.endsWith('>')) return true
    return false
  }
  return true
}

function findSafeLineCheckpoint(
  tokens: readonly SyntaxToken[],
  lang: string,
  commonLen: number,
): { prefixTokens: SyntaxToken[]; splitOffset: number } | null {
  const isLineOriented = LINE_ORIENTED_LANGS.has(lang)
  const isHtml = HTML_LANGS.has(lang)

  for (let i = tokens.length - 1; i >= 0; i--) {
    const tok = tokens[i]!
    if (tok.offset >= commonLen) continue
    const tokEnd = tok.offset + tok.text.length

    if (isLineOriented) {
      if (tokEnd <= commonLen && tok.text.endsWith('\n')) {
        return {
          prefixTokens: tokens.slice(0, i + 1),
          splitOffset: tokEnd,
        }
      }
      continue
    }

    if (tok.kind !== 'plain') continue
    const maxLocal = Math.min(tok.text.length, commonLen - tok.offset)
    const nl = tok.text.lastIndexOf('\n', maxLocal - 1)
    if (nl < 0) continue
    if (isHtml && !htmlOutsideTagBefore(tokens, i)) continue

    const splitOffset = tok.offset + nl + 1
    const prefixTokens = tokens.slice(0, i)
    const headText = tok.text.slice(0, nl + 1)
    if (headText) {
      prefixTokens.push({ kind: 'plain', text: headText, offset: tok.offset })
    }
    return { prefixTokens, splitOffset }
  }
  return null
}

/**
 * Incrementally tokenizes `code` using a previous `IncrementalTokenState` when possible.
 * Falls back to full `tokenizeCode` on language changes, shrinks, oversized blocks, or
 * when no clean pre-change newline boundary exists (e.g. inside an unclosed multiline comment).
 */
export function tokenizeCodeIncremental(
  prev: IncrementalTokenState | null,
  code: string,
  language?: string,
): IncrementalTokenState {
  const lang = normalizeCodeLanguage(language)
  if (!code) {
    return { code, language: lang, tokens: [], reusedTokens: 0 }
  }
  if (prev && prev.language === lang && prev.code === code) {
    return prev
  }
  if (
    !prev ||
    prev.language !== lang ||
    prev.code.length === 0 ||
    prev.code.length > MAX_HIGHLIGHT_CHARS ||
    code.length > MAX_HIGHLIGHT_CHARS
  ) {
    return {
      code,
      language: lang,
      tokens: tokenizeCode(code, lang),
      reusedTokens: 0,
    }
  }

  const commonLen = commonPrefixLength(prev.code, code)
  if (commonLen === 0) {
    return {
      code,
      language: lang,
      tokens: tokenizeCode(code, lang),
      reusedTokens: 0,
    }
  }

  const checkpoint = findSafeLineCheckpoint(prev.tokens, lang, commonLen)
  if (!checkpoint || checkpoint.splitOffset === 0) {
    return {
      code,
      language: lang,
      tokens: tokenizeCode(code, lang),
      reusedTokens: 0,
    }
  }

  const tailText = code.slice(checkpoint.splitOffset)
  const tailTokens = tokenizeCode(tailText, lang)
  const merged = checkpoint.prefixTokens
  const reusedTokens = merged.length

  for (let i = 0; i < tailTokens.length; i++) {
    const t = tailTokens[i]!
    const shiftedOffset = t.offset + checkpoint.splitOffset
    if (i === 0 && merged.length > 0) {
      const last = merged[merged.length - 1]!
      if (
        last.kind === t.kind &&
        last.offset + last.text.length === shiftedOffset
      ) {
        merged[merged.length - 1] = {
          kind: last.kind,
          text: last.text + t.text,
          offset: last.offset,
        }
        continue
      }
    }
    merged.push({ kind: t.kind, text: t.text, offset: shiftedOffset })
  }

  return {
    code,
    language: lang,
    tokens: merged,
    reusedTokens,
  }
}
