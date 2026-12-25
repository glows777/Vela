/**
 * Line-level incremental syntax tokenization cache with per-line lexer end-states
 * for streaming fenced code blocks. Reuses already-tokenized unchanged prefix
 * lines — including inside multiline block comments, template/raw literals,
 * triple-quoted docstrings, and multiline SQL/shell strings — and tokenizes only
 * the growing tail in O(delta) while producing output 100% identical to `tokenizeCode`.
 */

import {
  normalizeCodeLanguage,
  type SyntaxToken,
  type SyntaxTokenKind,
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
const JS_LANGS = new Set([
  'ts',
  'tsx',
  'mts',
  'cts',
  'typescript',
  'js',
  'jsx',
  'vela-ui',
  'mjs',
  'cjs',
  'javascript',
])
const GO_LANGS = new Set(['go', 'golang'])
const PY_LANGS = new Set(['py', 'python'])
const SH_LANGS = new Set(['bash', 'sh', 'zsh', 'shell'])
const BLOCK_COMMENT_LANGS = new Set([
  ...JS_LANGS,
  ...GO_LANGS,
  'rust',
  'rs',
  'sql',
  'jsonc',
  'css',
  'scss',
])

type LineLexerState =
  | { kind: 'normal' }
  | { kind: 'block-comment' }
  | { kind: 'html-comment' }
  | { kind: 'brace-end'; close: string; tokenKind: SyntaxTokenKind }
  | {
      kind: 'quoted'
      quote: string
      escapeMode: 'backslash' | 'double' | 'none'
      multiline: boolean
      tokenKind: SyntaxTokenKind
    }

type LineCheckpoint = {
  /** UTF-16 offset immediately after this line's `\n`. */
  endOffset: number
  /** Index of the token containing (or ending at) this line's `\n`. */
  tokenIndex: number
  /** Lexer state entering the next line at `endOffset`. */
  endState: LineLexerState
}

export type IncrementalTokenState = {
  code: string
  language: string
  tokens: readonly SyntaxToken[]
  lineCheckpoints: readonly LineCheckpoint[]
  reusedTokens: number
}

const NORMAL_STATE: LineLexerState = { kind: 'normal' }
const BLOCK_COMMENT_STATE: LineLexerState = { kind: 'block-comment' }
const HTML_COMMENT_STATE: LineLexerState = { kind: 'html-comment' }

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

function isShellBoundary(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === ' ' ||
    ch === '\t' ||
    ch === '\r' ||
    ch === '\n' ||
    ch === ';' ||
    ch === '|' ||
    ch === '&' ||
    ch === '('
  )
}

const RUST_LANGS = new Set(['rust', 'rs'])

function scanBlockEnd(text: string, start: number, close: string): number {
  const end = text.indexOf(close, start)
  return end === -1 ? text.length : end + close.length
}

function scanQuotedFrom(
  text: string,
  startIndex: number,
  quote: string,
  escapeMode: 'backslash' | 'double' | 'none',
  multiline: boolean,
): number {
  let i = startIndex
  while (i < text.length) {
    if (escapeMode === 'backslash' && text[i] === '\\') {
      i = Math.min(text.length, i + 2)
      continue
    }
    if (text.startsWith(quote, i)) {
      if (escapeMode === 'double' && text.startsWith(quote, i + quote.length)) {
        i += quote.length * 2
        continue
      }
      return i + quote.length
    }
    if (!multiline && text[i] === '\n') return i
    i++
  }
  return i
}

function resolveQuotedSubToken(
  lang: string,
  text: string,
  p: number,
  tokenKind: SyntaxTokenKind,
): {
  quoteStart: number
  quote: string
  escapeMode: 'backslash' | 'double' | 'none'
  multiline: boolean
} | null {
  const ch = text[p]
  if (!ch) return null

  if (JS_LANGS.has(lang)) {
    if (ch !== '"' && ch !== "'" && ch !== '`') return null
    return {
      quoteStart: p,
      quote: ch,
      escapeMode: 'backslash',
      multiline: ch === '`',
    }
  }

  if (GO_LANGS.has(lang)) {
    if (ch !== '"' && ch !== "'" && ch !== '`') return null
    return {
      quoteStart: p,
      quote: ch,
      escapeMode: ch === '`' ? 'none' : 'backslash',
      multiline: ch === '`',
    }
  }

  if (RUST_LANGS.has(lang)) {
    if (ch === '"') {
      return {
        quoteStart: p,
        quote: '"',
        escapeMode: 'backslash',
        multiline: false,
      }
    }
    if (ch === "'" && (text[p + 1] === '\\' || text[p + 2] === "'")) {
      return {
        quoteStart: p,
        quote: "'",
        escapeMode: 'backslash',
        multiline: false,
      }
    }
    return null
  }

  if (PY_LANGS.has(lang)) {
    const hasPref =
      'rfbuRFBU'.includes(ch) && (text[p + 1] === '"' || text[p + 1] === "'")
    const quoteStart = hasPref ? p + 1 : p
    const q = text[quoteStart]
    if (q !== '"' && q !== "'") return null
    const triple = q.repeat(3)
    const isTriple = text.startsWith(triple, quoteStart)
    return {
      quoteStart,
      quote: isTriple ? triple : q,
      escapeMode: 'backslash',
      multiline: isTriple,
    }
  }

  if (lang === 'sql') {
    if (tokenKind === 'str' && ch === "'") {
      return {
        quoteStart: p,
        quote: "'",
        escapeMode: 'double',
        multiline: true,
      }
    }
    if (tokenKind === 'type' && ch === '"') {
      return {
        quoteStart: p,
        quote: '"',
        escapeMode: 'double',
        multiline: true,
      }
    }
    return null
  }

  if (SH_LANGS.has(lang) && tokenKind === 'str') {
    if (ch === '"') {
      return {
        quoteStart: p,
        quote: '"',
        escapeMode: 'backslash',
        multiline: true,
      }
    }
    if (ch === "'") {
      return {
        quoteStart: p,
        quote: "'",
        escapeMode: 'none',
        multiline: true,
      }
    }
    return null
  }

  if (
    lang === 'json' ||
    lang === 'jsonc' ||
    lang === 'css' ||
    lang === 'scss'
  ) {
    if (ch !== '"' && ch !== "'") return null
    return {
      quoteStart: p,
      quote: ch,
      escapeMode: 'backslash',
      multiline: false,
    }
  }

  return null
}

/**
 * Infers the exact lexer end-state entering the next line after `\n` at
 * `nlLocalIndex` inside `tokens[tokenIndex]`. Walks sub-tokens across merged
 * same-kind tokens (e.g. adjacent `'a'"b\nc"`, `"""a"""'''b\nc'''`, or
 * `` `a`"b\\\nc" ``) so earlier closed constructs never misclassify a later
 * construct in the same merged token.
 */
function inferNewlineState(
  lang: string,
  tokens: readonly SyntaxToken[],
  tokenIndex: number,
  nlLocalIndex: number,
): LineLexerState | null {
  const tok = tokens[tokenIndex]!
  const atTokenEnd = nlLocalIndex === tok.text.length - 1

  if (LINE_ORIENTED_LANGS.has(lang)) {
    return atTokenEnd ? NORMAL_STATE : null
  }

  if (tok.kind === 'plain') {
    if (HTML_LANGS.has(lang) && !htmlOutsideTagBefore(tokens, tokenIndex)) {
      return null
    }
    return NORMAL_STATE
  }

  if (tok.kind === 'op' && SH_LANGS.has(lang) && atTokenEnd) {
    // Escaped newline `\\\n` consumes the newline and leaves the next line in normal state.
    return NORMAL_STATE
  }

  if (tok.kind === 'cm') {
    let p = 0
    while (p <= nlLocalIndex) {
      if (BLOCK_COMMENT_LANGS.has(lang) && tok.text.startsWith('/*', p)) {
        const end = scanBlockEnd(tok.text, p + 2, '*/')
        if (nlLocalIndex < end) return BLOCK_COMMENT_STATE
        p = end
        continue
      }
      if (HTML_LANGS.has(lang) && tok.text.startsWith('<!--', p)) {
        const end = scanBlockEnd(tok.text, p + 4, '-->')
        if (nlLocalIndex < end) return HTML_COMMENT_STATE
        p = end
        continue
      }
      return null
    }
    return null
  }

  if (tok.kind === 'str' || tok.kind === 'type') {
    if (tok.kind === 'type' && SH_LANGS.has(lang)) {
      let p = 0
      while (p <= nlLocalIndex) {
        if (tok.text[p] !== '$') return null
        if (tok.text[p + 1] === '{') {
          const end = scanBlockEnd(tok.text, p + 2, '}')
          if (nlLocalIndex < end) {
            return { kind: 'brace-end', close: '}', tokenKind: 'type' }
          }
          p = end
          continue
        }
        const nextCh = tok.text[p + 1]
        if (nextCh && '?$!#@*0123456789'.includes(nextCh)) {
          p += 2
          continue
        }
        let j = p + 1
        while (j < tok.text.length && /[A-Za-z0-9_$]/.test(tok.text[j]!)) j++
        if (j <= p + 1) return null
        p = j
      }
      return null
    }

    let p = 0
    while (p <= nlLocalIndex) {
      const sub = resolveQuotedSubToken(lang, tok.text, p, tok.kind)
      if (!sub) return null
      const end = scanQuotedFrom(
        tok.text,
        sub.quoteStart + sub.quote.length,
        sub.quote,
        sub.escapeMode,
        sub.multiline,
      )
      if (nlLocalIndex < end) {
        return {
          kind: 'quoted',
          quote: sub.quote,
          escapeMode: sub.escapeMode,
          multiline: sub.multiline,
          tokenKind: tok.kind,
        }
      }
      if (end <= p) return null
      p = end
    }
    return null
  }

  return null
}

function appendCheckpoints(
  out: LineCheckpoint[],
  lang: string,
  tokens: readonly SyntaxToken[],
  startTokenIndex: number,
  minEndOffset: number,
): void {
  for (let i = startTokenIndex; i < tokens.length; i++) {
    const tok = tokens[i]!
    if (!tok.text.includes('\n')) continue
    let searchFrom = Math.max(0, minEndOffset - tok.offset - 1)
    while (searchFrom < tok.text.length) {
      const nl = tok.text.indexOf('\n', searchFrom)
      if (nl === -1) break
      const endOffset = tok.offset + nl + 1
      if (endOffset > minEndOffset) {
        const endState = inferNewlineState(lang, tokens, i, nl)
        if (endState) {
          out.push({ endOffset, tokenIndex: i, endState })
        }
      }
      searchFrom = nl + 1
    }
  }
}

function findLastCheckpointBefore(
  checkpoints: readonly LineCheckpoint[],
  commonLen: number,
): number {
  let lo = 0
  let hi = checkpoints.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (checkpoints[mid]!.endOffset <= commonLen) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found
}

/**
 * Tokenizes `tailText` starting from `state`. Returns `null` only when a shell
 * multiline string closes immediately before a non-boundary token (e.g. `"a"#b`),
 * in which case the caller steps back to an earlier normal checkpoint.
 */
function tokenizeTailFromState(
  tailText: string,
  lang: string,
  state: LineLexerState,
): SyntaxToken[] | null {
  if (!tailText) return []
  if (state.kind === 'normal') {
    return tokenizeCode(tailText, lang)
  }

  let contEnd: number
  let contKind: SyntaxTokenKind
  if (state.kind === 'block-comment') {
    const close = tailText.indexOf('*/')
    contEnd = close === -1 ? tailText.length : close + 2
    contKind = 'cm'
  } else if (state.kind === 'html-comment') {
    const close = tailText.indexOf('-->')
    contEnd = close === -1 ? tailText.length : close + 3
    contKind = 'cm'
  } else if (state.kind === 'brace-end') {
    const close = tailText.indexOf(state.close)
    contEnd = close === -1 ? tailText.length : close + state.close.length
    contKind = state.tokenKind
  } else {
    contEnd = scanQuotedFrom(
      tailText,
      0,
      state.quote,
      state.escapeMode,
      state.multiline,
    )
    contKind = state.tokenKind
  }

  if (
    SH_LANGS.has(lang) &&
    contEnd < tailText.length &&
    !isShellBoundary(tailText[contEnd])
  ) {
    return null
  }

  const out: SyntaxToken[] = []
  if (contEnd > 0) {
    out.push({ kind: contKind, text: tailText.slice(0, contEnd), offset: 0 })
  }
  if (contEnd < tailText.length) {
    const rest = tokenizeCode(tailText.slice(contEnd), lang)
    for (const token of rest) {
      const shiftedOffset = token.offset + contEnd
      const last = out.at(-1)
      if (
        last &&
        last.kind === token.kind &&
        last.offset + last.text.length === shiftedOffset
      ) {
        last.text += token.text
      } else {
        out.push({ kind: token.kind, text: token.text, offset: shiftedOffset })
      }
    }
  }
  return out
}

function buildFreshState(code: string, lang: string): IncrementalTokenState {
  const tokens = tokenizeCode(code, lang)
  const lineCheckpoints: LineCheckpoint[] = []
  appendCheckpoints(lineCheckpoints, lang, tokens, 0, 0)
  return {
    code,
    language: lang,
    tokens,
    lineCheckpoints,
    reusedTokens: 0,
  }
}

/**
 * Incrementally tokenizes `code` using a previous `IncrementalTokenState` when possible.
 * Reuses all unchanged prefix lines — including across multiline comments, template/raw
 * literals, triple-quoted strings, and multiline SQL/shell strings — and falls back to
 * full `tokenizeCode` only on language changes, oversized blocks, or prefix-0 edits.
 */
export function tokenizeCodeIncremental(
  prev: IncrementalTokenState | null,
  code: string,
  language?: string,
): IncrementalTokenState {
  const lang = normalizeCodeLanguage(language)
  if (!code) {
    return {
      code,
      language: lang,
      tokens: [],
      lineCheckpoints: [],
      reusedTokens: 0,
    }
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
    return buildFreshState(code, lang)
  }

  const commonLen = commonPrefixLength(prev.code, code)
  if (commonLen === 0 || prev.lineCheckpoints.length === 0) {
    return buildFreshState(code, lang)
  }

  let cpIndex = findLastCheckpointBefore(prev.lineCheckpoints, commonLen)
  let tailTokens: SyntaxToken[] | null = null
  let checkpoint: LineCheckpoint | undefined

  while (cpIndex >= 0) {
    const candidate = prev.lineCheckpoints[cpIndex]!
    const tailText = code.slice(candidate.endOffset)
    const result = tokenizeTailFromState(tailText, lang, candidate.endState)
    if (result !== null) {
      checkpoint = candidate
      tailTokens = result
      break
    }
    cpIndex--
  }

  if (!checkpoint || !tailTokens || checkpoint.endOffset === 0) {
    return buildFreshState(code, lang)
  }

  const splitOffset = checkpoint.endOffset
  const splitTok = prev.tokens[checkpoint.tokenIndex]!
  const merged = prev.tokens.slice(0, checkpoint.tokenIndex)
  const headText = splitTok.text.slice(0, splitOffset - splitTok.offset)
  if (headText) {
    merged.push({
      kind: splitTok.kind,
      text: headText,
      offset: splitTok.offset,
    })
  }
  const reusedTokens = merged.length
  const scanStartIndex = Math.max(0, merged.length - 1)

  for (let i = 0; i < tailTokens.length; i++) {
    const t = tailTokens[i]!
    const shiftedOffset = t.offset + splitOffset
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

  const lineCheckpoints = prev.lineCheckpoints.slice(0, cpIndex + 1)
  appendCheckpoints(lineCheckpoints, lang, merged, scanStartIndex, splitOffset)

  return {
    code,
    language: lang,
    tokens: merged,
    lineCheckpoints,
    reusedTokens,
  }
}
