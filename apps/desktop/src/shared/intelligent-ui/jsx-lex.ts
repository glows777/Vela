/**
 * Shared pure-TS JSX/JS lexical helpers for Vela Intelligent UI streaming
 * auto-closing, PTY soft-wrap normalization, and full-message MDX scanning.
 *
 * Zero DOM, Node, or React imports so Desktop main, renderer, worker, and
 * Mobile Bridge share identical scanning behavior.
 */

const IDENT_START_RE = /[A-Za-z_$]/
const IDENT_CHAR_RE = /[A-Za-z0-9_$-]/
export const JSX_TAG_START_RE = /[A-Z]/
export const JSX_TAG_CHAR_RE = /[A-Za-z0-9_.]/

const JSX_PREFIX_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'yield',
  'await',
  'default',
  'else',
  'do',
  'in',
  'of',
  'typeof',
  'void',
])

export function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

export function canStartJsxAfterToken(prevToken: string): boolean {
  if (prevToken === '') return true
  if (JSX_PREFIX_KEYWORDS.has(prevToken)) return true
  const last = prevToken[prevToken.length - 1] ?? ''
  return (
    last === '(' ||
    last === '[' ||
    last === '{' ||
    last === ',' ||
    last === ':' ||
    last === '?' ||
    last === '=' ||
    last === '&' ||
    last === '|' ||
    last === '!' ||
    last === ';' ||
    prevToken === '=>' ||
    prevToken === '??'
  )
}

/**
 * If `source[slashIdx]` starts a closed JS regex literal (`/pattern/flags`),
 * returns the index of the final character of the regex literal; otherwise -1.
 */
function scanRegexLiteralEnd(source: string, slashIdx: number): number {
  const len = source.length
  let j = slashIdx + 1
  let inClass = false
  while (j < len) {
    const ch = source[j]!
    if (ch === '\n' || ch === '\r') return -1
    if (ch === '\\' && j + 1 < len) {
      j += 2
      continue
    }
    if (ch === '[') {
      inClass = true
      j++
      continue
    }
    if (ch === ']' && inClass) {
      inClass = false
      j++
      continue
    }
    if (ch === '/' && !inClass) {
      j++
      while (j < len && /[a-zA-Z]/.test(source[j]!)) j++
      return j - 1
    }
    j++
  }
  return -1
}

function canStartRegexBefore(source: string, slashIdx: number): boolean {
  let k = slashIdx - 1
  while (k >= 0 && isWhitespace(source[k]!)) k--
  if (k < 0) return true
  const prev = source[k]!
  if (
    prev === '(' ||
    prev === '[' ||
    prev === '{' ||
    prev === ',' ||
    prev === ':' ||
    prev === '?' ||
    prev === '=' ||
    prev === '&' ||
    prev === '|' ||
    prev === '!' ||
    prev === ';' ||
    prev === '+' ||
    prev === '-' ||
    prev === '*' ||
    prev === '%' ||
    prev === '<' ||
    prev === '>'
  ) {
    return true
  }
  if (IDENT_CHAR_RE.test(prev)) {
    let start = k
    while (start > 0 && IDENT_CHAR_RE.test(source[start - 1]!)) start--
    return JSX_PREFIX_KEYWORDS.has(source.slice(start, k + 1))
  }
  return false
}

/** Reads an identifier or 2-char JSX-prefix operator (`=>` / `??`) starting at `i`. */
export function readCodeToken(
  source: string,
  i: number,
): { readonly token: string; readonly end: number } {
  const len = source.length
  const ch = source[i]!
  const next = i + 1 < len ? source[i + 1]! : ''
  if (IDENT_START_RE.test(ch)) {
    let end = i + 1
    while (end < len && IDENT_CHAR_RE.test(source[end]!)) end++
    return { token: source.slice(i, end), end: end - 1 }
  }
  if ((ch === '=' && next === '>') || (ch === '?' && next === '?')) {
    return { token: ch + next, end: i + 1 }
  }
  return { token: ch, end: i }
}

/**
 * Scans balanced JS starting at `start`, skipping line/block comments, strings,
 * and template literals with nested `${...}` interpolations.
 * - When `stopTag` is set, stops when `source` matches `stopTag` outside strings/comments.
 * - Otherwise starts at `initialBraceDepth = 1` and stops when brace depth hits `0`.
 */
export function scanJsBalanced(
  source: string,
  start: number,
  options: { readonly stopTag?: string; readonly initialBraceDepth?: number },
): number {
  const len = source.length
  const stopTag = options.stopTag
  let depth = options.initialBraceDepth ?? 0
  let quote: '"' | "'" | '`' | null = null
  const templateDepths: number[] = []

  for (let i = start; i < len; i++) {
    const ch = source[i]!
    const next = i + 1 < len ? source[i + 1]! : ''

    if (quote !== null) {
      if (ch === '\\') {
        i++
      } else if (quote === '`' && ch === '$' && next === '{') {
        templateDepths.push(depth)
        depth++
        quote = null
        i++
      } else if (ch === quote) {
        quote = null
      }
      continue
    }

    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', i + 2)
      if (nl < 0) return -1
      i = nl
      continue
    }
    if (ch === '/' && next === '*') {
      const close = source.indexOf('*/', i + 2)
      if (close < 0) return -1
      i = close + 1
      continue
    }
    if (ch === '/' && canStartRegexBefore(source, i)) {
      const regexEnd = scanRegexLiteralEnd(source, i)
      if (regexEnd >= 0) {
        i = regexEnd
        continue
      }
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      continue
    }
    if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (!stopTag && depth === 0) return i
      if (depth < 0) depth = 0
      if (
        templateDepths.length > 0 &&
        templateDepths[templateDepths.length - 1] === depth
      ) {
        templateDepths.pop()
        quote = '`'
      }
    } else if (
      stopTag &&
      ch === stopTag[0] &&
      source.slice(i, i + stopTag.length) === stopTag
    ) {
      return i
    }
  }

  return -1
}

export type AttrArrayTracker = {
  state: 'before' | 'open' | 'closed' | 'invalid'
  start: number
  bracketDepth: number
  parenDepth: number
  itemHasToken: boolean
  itemFirstChar: string
  lastCompleteItemEnd: number
  closeEnd: number
}

export function createAttrArrayTracker(): AttrArrayTracker {
  return {
    state: 'before',
    start: -1,
    bracketDepth: 0,
    parenDepth: 0,
    itemHasToken: false,
    itemFirstChar: '',
    lastCompleteItemEnd: -1,
    closeEnd: -1,
  }
}

export function resetAttrArrayTracker(
  tracker: AttrArrayTracker,
  initial: 'before' | 'invalid' = 'before',
): void {
  tracker.state = initial
  tracker.start = -1
  tracker.bracketDepth = 0
  tracker.parenDepth = 0
  tracker.itemHasToken = false
  tracker.itemFirstChar = ''
  tracker.lastCompleteItemEnd = -1
  tracker.closeEnd = -1
}

function atArrayItemTop(tracker: AttrArrayTracker, exprDepth: number): boolean {
  return (
    tracker.state === 'open' &&
    exprDepth === 1 &&
    tracker.bracketDepth === 1 &&
    tracker.parenDepth === 0
  )
}

export function onAttrArrayQuoteOpen(
  tracker: AttrArrayTracker,
  exprDepth: number,
  quote: '"' | "'" | '`',
): void {
  if (tracker.state === 'before' || tracker.state === 'closed') {
    tracker.state = 'invalid'
  } else if (atArrayItemTop(tracker, exprDepth)) {
    tracker.itemHasToken = true
    if (!tracker.itemFirstChar) tracker.itemFirstChar = quote
  }
}

export function onAttrArrayQuoteClose(
  tracker: AttrArrayTracker,
  exprDepth: number,
  closedQuote: '"' | "'" | '`',
  idx: number,
): void {
  if (
    atArrayItemTop(tracker, exprDepth) &&
    tracker.itemFirstChar === closedQuote
  ) {
    tracker.lastCompleteItemEnd = idx + 1
  }
}

/**
 * Tracks a top-level array literal inside a JSX attribute expression
 * (`options={[...]}` / `rows={[...]}` / `data={[...]}`). Returns `true` when
 * the character was consumed without needing further outer brace handling.
 */
export function advanceAttrArrayChar(
  tracker: AttrArrayTracker,
  ch: string,
  idx: number,
  exprDepth: number,
): boolean {
  if (tracker.state === 'before' && !isWhitespace(ch)) {
    if (ch === '[' && exprDepth === 1) {
      tracker.state = 'open'
      tracker.start = idx
      tracker.bracketDepth = 1
      tracker.parenDepth = 0
      tracker.itemHasToken = false
      tracker.itemFirstChar = ''
      tracker.lastCompleteItemEnd = -1
      return true
    }
    tracker.state = 'invalid'
    return false
  }
  if (tracker.state === 'closed' && !isWhitespace(ch) && ch !== '}') {
    tracker.state = 'invalid'
    return false
  }
  if (tracker.state !== 'open') return false

  if (ch === '{') {
    if (atArrayItemTop(tracker, exprDepth)) {
      tracker.itemHasToken = true
      if (!tracker.itemFirstChar) tracker.itemFirstChar = '{'
    }
    return false
  }
  if (ch === '}') {
    if (
      atArrayItemTop(tracker, exprDepth - 1) &&
      tracker.itemFirstChar === '{'
    ) {
      tracker.lastCompleteItemEnd = idx + 1
    }
    return false
  }
  if (ch === '[') {
    if (atArrayItemTop(tracker, exprDepth)) {
      tracker.itemHasToken = true
      if (!tracker.itemFirstChar) tracker.itemFirstChar = '['
    }
    tracker.bracketDepth++
    return true
  }
  if (ch === ']') {
    tracker.bracketDepth--
    if (tracker.bracketDepth === 0 && exprDepth === 1) {
      tracker.state = 'closed'
      tracker.closeEnd = idx + 1
    } else if (
      atArrayItemTop(tracker, exprDepth) &&
      tracker.itemFirstChar === '['
    ) {
      tracker.lastCompleteItemEnd = idx + 1
    }
    return true
  }
  if (ch === '(') {
    tracker.parenDepth++
    return true
  }
  if (ch === ')') {
    tracker.parenDepth = Math.max(0, tracker.parenDepth - 1)
    return true
  }
  if (ch === ',' && atArrayItemTop(tracker, exprDepth)) {
    if (tracker.itemHasToken) tracker.lastCompleteItemEnd = idx
    tracker.itemHasToken = false
    tracker.itemFirstChar = ''
    return true
  }
  if (!isWhitespace(ch) && atArrayItemTop(tracker, exprDepth)) {
    tracker.itemHasToken = true
    if (!tracker.itemFirstChar) tracker.itemFirstChar = ch
  }
  return false
}

type JsxWalkResult = {
  readonly end: number
  readonly closed: boolean
  readonly normalized: string
}

/**
 * Single JSX/JS walker powering both balanced `findJsxBlockEnd` and
 * `normalizePtySoftWrappedStrings` with zero duplicated tag/expression state.
 */
function walkJsxSource(
  source: string,
  start: number,
  options: {
    readonly initialMode: 'code' | 'jsx-tag'
    readonly stopAtRootClose: boolean
    readonly collapseSoftWraps: boolean
  },
): JsxWalkResult {
  const len = source.length
  const jsxStack: string[] = []
  const exprStack: Array<'jsx-expr' | 'template-expr' | 'brace'> = []
  let mode: 'code' | 'jsx-children' | 'jsx-tag' = options.initialMode
  const lex: {
    quote: '"' | "'" | '`' | null
    comment: 'line' | 'block' | null
  } = { quote: null, comment: null }
  let attrQuote: '"' | "'" | null = null
  let inAttrExpr = false
  let attrExprDepth = 0
  const attrTemplateDepths: number[] = []
  let tagIsClosing = false
  let tagNameDone = false
  let tagName = ''
  let awaitingAttrValue = false
  let prevCodeToken = ''
  let out = ''

  const emit = (s: string) => {
    if (options.collapseSoftWraps) out += s
  }

  const collapseSoftWrap = (idx: number, closingQuote: '"' | "'"): number => {
    let j = idx + 1
    if (source[idx] === '\r' && source[j] === '\n') j++
    while (j < len && (source[j] === ' ' || source[j] === '\t')) j++
    const prevOut = out.length > 0 ? out[out.length - 1] : ''
    const nextCh = j < len ? source[j] : ''
    if (prevOut !== ' ' && nextCh !== closingQuote) out += ' '
    return j - 1
  }

  const enterNextModeAfterTag = (): 'code' | 'jsx-children' =>
    jsxStack.length > 0 ? 'jsx-children' : 'code'

  const tryOpenJsLiteral = (idx: number, ch: string, next: string): number => {
    if (ch === '/' && next === '/') {
      emit('//')
      lex.comment = 'line'
      return idx + 1
    }
    if (ch === '/' && next === '*') {
      emit('/*')
      lex.comment = 'block'
      return idx + 1
    }
    if (ch === '/' && canStartRegexBefore(source, idx)) {
      const regexEnd = scanRegexLiteralEnd(source, idx)
      if (regexEnd >= 0) {
        emit(source.slice(idx, regexEnd + 1))
        prevCodeToken = 'REGEX'
        return regexEnd
      }
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      emit(ch)
      lex.quote = ch
      return idx
    }
    return -1
  }

  for (let i = start; i < len; i++) {
    const ch = source[i]!
    const next = i + 1 < len ? source[i + 1]! : ''

    if (lex.comment === 'line') {
      emit(ch)
      if (ch === '\n') lex.comment = null
      continue
    }
    if (lex.comment === 'block') {
      emit(ch)
      if (ch === '*' && next === '/') {
        emit(next)
        lex.comment = null
        i++
      }
      continue
    }
    if (lex.quote !== null) {
      if (ch === '\\' && i + 1 < len) {
        emit(ch + next)
        i++
        continue
      }
      if (
        options.collapseSoftWraps &&
        (lex.quote === '"' || lex.quote === "'") &&
        (ch === '\n' || ch === '\r')
      ) {
        i = collapseSoftWrap(i, lex.quote)
        continue
      }
      if (lex.quote === '`' && ch === '$' && next === '{') {
        emit('${')
        lex.quote = null
        if (mode === 'jsx-tag' && inAttrExpr) {
          attrTemplateDepths.push(attrExprDepth)
          attrExprDepth++
        } else {
          exprStack.push('template-expr')
          prevCodeToken = '{'
        }
        i++
        continue
      }
      emit(ch)
      if (ch === lex.quote) {
        lex.quote = null
        prevCodeToken = 'LITERAL'
      }
      continue
    }

    if (mode === 'jsx-tag') {
      if (tagIsClosing) {
        emit(ch)
        if (ch === '>') {
          const closingName = tagName.trim()
          for (let j = jsxStack.length - 1; j >= 0; j--) {
            if (jsxStack[j] === closingName) {
              jsxStack.splice(j, 1)
              break
            }
          }
          if (
            options.stopAtRootClose &&
            jsxStack.length === 0 &&
            exprStack.length === 0
          ) {
            return { end: i + 1, closed: true, normalized: out }
          }
          mode = enterNextModeAfterTag()
          if (mode === 'code') prevCodeToken = 'JSX'
        } else if (!isWhitespace(ch)) {
          tagName += ch
        }
        continue
      }

      if (attrQuote !== null) {
        if (ch === '\\' && i + 1 < len) {
          emit(ch + next)
          i++
          continue
        }
        if (options.collapseSoftWraps && (ch === '\n' || ch === '\r')) {
          i = collapseSoftWrap(i, attrQuote)
          continue
        }
        emit(ch)
        if (ch === attrQuote) {
          attrQuote = null
          awaitingAttrValue = false
        }
        continue
      }

      if (inAttrExpr) {
        const litEnd = tryOpenJsLiteral(i, ch, next)
        if (litEnd >= 0) {
          i = litEnd
          continue
        }
        emit(ch)
        if (ch === '{') {
          attrExprDepth++
        } else if (ch === '}') {
          attrExprDepth--
          if (
            attrTemplateDepths.length > 0 &&
            attrTemplateDepths[attrTemplateDepths.length - 1] === attrExprDepth
          ) {
            attrTemplateDepths.pop()
            lex.quote = '`'
          } else if (attrExprDepth === 0) {
            inAttrExpr = false
            awaitingAttrValue = false
          }
        }
        continue
      }

      if (!tagNameDone) {
        if (tagName === '' && ch === '>') {
          emit(ch)
          jsxStack.push('')
          mode = 'jsx-children'
          continue
        }
        if (JSX_TAG_CHAR_RE.test(ch)) {
          emit(ch)
          tagName += ch
          continue
        }
        tagNameDone = true
      }

      if (ch === '/' && next === '>') {
        emit('/>')
        i++
        if (
          options.stopAtRootClose &&
          jsxStack.length === 0 &&
          exprStack.length === 0
        ) {
          return { end: i + 1, closed: true, normalized: out }
        }
        mode = enterNextModeAfterTag()
        if (mode === 'code') prevCodeToken = 'JSX'
        continue
      }
      if (ch === '>') {
        emit(ch)
        jsxStack.push(tagName)
        mode = 'jsx-children'
        continue
      }

      emit(ch)
      if (ch === '=') {
        awaitingAttrValue = true
      } else if (awaitingAttrValue && (ch === '"' || ch === "'")) {
        attrQuote = ch
      } else if (ch === '{') {
        inAttrExpr = true
        attrExprDepth = 1
      }
      continue
    }

    if (mode === 'jsx-children') {
      emit(ch)
      if (ch === '<') {
        if (next === '/') {
          emit(next)
          i++
          mode = 'jsx-tag'
          tagIsClosing = true
          tagNameDone = true
          tagName = ''
          awaitingAttrValue = false
        } else if (next === '>' || JSX_TAG_START_RE.test(next)) {
          mode = 'jsx-tag'
          tagIsClosing = false
          tagNameDone = false
          tagName = ''
          awaitingAttrValue = false
        }
      } else if (ch === '{') {
        exprStack.push('jsx-expr')
        mode = 'code'
        prevCodeToken = '{'
      }
      continue
    }

    // Mode: JS code
    const codeLitEnd = tryOpenJsLiteral(i, ch, next)
    if (codeLitEnd >= 0) {
      i = codeLitEnd
      continue
    }
    if (isWhitespace(ch)) {
      emit(ch)
      continue
    }
    if (ch === '}') {
      emit(ch)
      const top = exprStack.pop()
      if (top === 'template-expr') lex.quote = '`'
      else if (top === 'jsx-expr') mode = 'jsx-children'
      else prevCodeToken = '}'
      continue
    }
    if (
      ch === '<' &&
      canStartJsxAfterToken(prevCodeToken) &&
      (next === '>' || JSX_TAG_START_RE.test(next))
    ) {
      emit(ch)
      mode = 'jsx-tag'
      tagIsClosing = false
      tagNameDone = false
      tagName = ''
      awaitingAttrValue = false
      continue
    }
    if (ch === '{') {
      emit(ch)
      exprStack.push('brace')
      prevCodeToken = '{'
      continue
    }
    const { token, end } = readCodeToken(source, i)
    emit(token)
    prevCodeToken = token
    i = end
  }

  return { end: len, closed: false, normalized: out }
}

/**
 * Collapses PTY-inserted hard line wraps (`\r?\n[ \t]*`) inside double- or
 * single-quoted strings in JS code or JSX attributes while preserving template
 * literal bodies, comments, and JSX text children.
 */
export function normalizePtySoftWrappedStrings(source: string): string {
  if (!source.includes('\n') && !source.includes('\r')) return source
  return walkJsxSource(source, 0, {
    initialMode: 'code',
    stopAtRootClose: false,
    collapseSoftWraps: true,
  }).normalized
}

/**
 * Finds the exclusive end offset of a balanced JSX element starting at `start`
 * (`source[start] === '<'`). Returns `{ end: source.length, closed: false }`
 * when EOF is reached before the root element closes.
 */
export function findJsxBlockEnd(
  source: string,
  start: number,
): { readonly end: number; readonly closed: boolean } {
  const res = walkJsxSource(source, start + 1, {
    initialMode: 'jsx-tag',
    stopAtRootClose: true,
    collapseSoftWraps: false,
  })
  return { end: res.end, closed: res.closed }
}
