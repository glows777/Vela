/**
 * Streaming JSX/TS auto-closer for Vela Intelligent UI.
 *
 * Pure TypeScript with zero DOM or Node dependencies so Desktop main,
 * Mobile Bridge, and unit tests share identical streaming behavior.
 */

import {
  type AttrArrayTracker,
  advanceAttrArrayChar,
  canStartJsxAfterToken,
  createAttrArrayTracker,
  isWhitespace,
  JSX_TAG_CHAR_RE,
  JSX_TAG_START_RE,
  normalizePtySoftWrappedStrings,
  onAttrArrayQuoteClose,
  onAttrArrayQuoteOpen,
  readCodeToken,
  resetAttrArrayTracker,
} from './jsx-lex.ts'

export type AutoCloseOptions = {
  /**
   * Tolerate PTY-inserted hard line wraps inside double/single-quoted string
   * props (e.g. `claude` / `codex` `source: 'pty'` streams).
   */
  readonly ptySoftWrap?: boolean
}

export type AutoCloseResult =
  | {
      readonly status: 'pending'
      readonly source: string
      readonly autoClosedCount: number
    }
  | {
      readonly status: 'ready'
      readonly source: string
      readonly autoClosedCount: number
    }

type DirectLiteralState = 'before' | 'open' | 'closed' | 'invalid'

type StackFrame =
  | {
      readonly kind: 'paren'
      readonly start: number
    }
  | {
      readonly kind: 'bracket'
      readonly start: number
    }
  | {
      readonly kind: 'brace'
      readonly start: number
      readonly isJsxExpr: boolean
      readonly isTemplateExpr: boolean
      hasCompletedJsx: boolean
      directLiteralState: DirectLiteralState
    }
  | {
      readonly kind: 'jsx'
      readonly tagName: string
      readonly isFragment: boolean
      readonly openStart: number
    }

type OpenTagState = {
  readonly tagStart: number
  tagName: string
  nameDone: boolean
  lastSafeAttrEnd: number
  attrCount: number
  awaitingAttrValue: boolean
  inAttrExpr: boolean
  attrExprDepth: number
  readonly attrTemplateDepths: number[]
  readonly attrArray: AttrArrayTracker
  attrQuote: '"' | "'" | null
  readonly isClosing: boolean
}

function topFrame(stack: readonly StackFrame[]): StackFrame | undefined {
  return stack.length > 0 ? stack[stack.length - 1] : undefined
}

function markCompletedJsxOnAncestorExpr(stack: StackFrame[]): void {
  for (let i = stack.length - 1; i >= 0; i--) {
    const frame = stack[i]!
    if (frame.kind === 'brace' && frame.isJsxExpr) {
      frame.hasCompletedJsx = true
      return
    }
    if (frame.kind === 'jsx') return
  }
}

function endsWithDanglingOperator(fragment: string): boolean {
  const trimmed = fragment.trimEnd()
  if (trimmed.length === 0) return false
  return /(?:&&|\|\||\?\?|=>|[?:,=+\-*/%!&|^~])$/.test(trimmed)
}

function invalidateDirectLiteral(stack: readonly StackFrame[]): void {
  const top = topFrame(stack)
  if (top?.kind === 'brace' && top.isJsxExpr) {
    top.directLiteralState = 'invalid'
  }
}

const INCOMPLETE_HEX_OR_UNICODE_ESCAPE_RE =
  /\\(?:x[0-9a-fA-F]?|u(?:[0-9a-fA-F]{0,3}|\{[0-9a-fA-F]*))$/

/**
 * Strips any dangling escape sequence at the tail of an open string/template
 * literal (an odd run of trailing backslashes or an incomplete `\x`/`\u` escape)
 * so appending the synthetic closing quote always yields valid JS syntax.
 */
function sanitizeTrailingLiteralEscape(text: string): string {
  let backslashes = 0
  for (let i = text.length - 1; i >= 0 && text[i] === '\\'; i--) {
    backslashes++
  }
  if (backslashes % 2 === 1) {
    return text.slice(0, -1)
  }
  const incomplete = INCOMPLETE_HEX_OR_UNICODE_ESCAPE_RE.exec(text)
  if (incomplete) {
    let prefixBackslashes = 0
    for (let i = incomplete.index - 1; i >= 0 && text[i] === '\\'; i--) {
      prefixBackslashes++
    }
    if (prefixBackslashes % 2 === 0) {
      return text.slice(0, incomplete.index)
    }
  }
  return text
}

function createOpenTag(tagStart: number, isClosing = false): OpenTagState {
  return {
    tagStart,
    tagName: '',
    nameDone: isClosing,
    lastSafeAttrEnd: tagStart,
    attrCount: 0,
    awaitingAttrValue: false,
    inAttrExpr: false,
    attrExprDepth: 0,
    attrTemplateDepths: [],
    attrArray: createAttrArrayTracker(),
    attrQuote: null,
    isClosing,
  }
}

/**
 * Balances incomplete JSX tags, expressions, array literal props, strings, and
 * outer delimiters so streaming chunks compile incrementally without flashing errors.
 */
export function autoCloseStreamingJsx(
  rawSource: string,
  options: AutoCloseOptions = {},
): AutoCloseResult {
  const source = options.ptySoftWrap
    ? normalizePtySoftWrappedStrings(rawSource)
    : rawSource
  const len = source.length
  const stack: StackFrame[] = []
  let mode: 'code' | 'jsx-children' | 'jsx-tag' = 'code'
  let quote: '"' | "'" | '`' | null = null
  let comment: 'line' | 'block' | null = null
  let tag: OpenTagState | null = null
  let prevCodeToken = ''
  let sawAnyJsx = false

  for (let i = 0; i < len; i++) {
    const ch = source[i]!
    const next = i + 1 < len ? source[i + 1]! : ''

    // Active comments (in code or inside JSX attribute expressions).
    if (comment === 'line') {
      if (ch === '\n') comment = null
      continue
    }
    if (comment === 'block') {
      if (ch === '*' && next === '/') {
        comment = null
        i++
      }
      continue
    }

    // Active JS string or template literal.
    if (quote !== null) {
      if (ch === '\\') {
        i++
        continue
      }
      if (quote === '`' && ch === '$' && next === '{') {
        quote = null
        if (mode === 'jsx-tag' && tag?.inAttrExpr) {
          tag.attrTemplateDepths.push(tag.attrExprDepth)
          tag.attrExprDepth++
        } else {
          stack.push({
            kind: 'brace',
            start: i,
            isJsxExpr: false,
            isTemplateExpr: true,
            hasCompletedJsx: false,
            directLiteralState: 'invalid',
          })
          prevCodeToken = '{'
        }
        i++
        continue
      }
      if (ch === quote) {
        const closedQuote = quote
        quote = null
        prevCodeToken = 'LITERAL'
        if (mode === 'jsx-tag' && tag?.inAttrExpr) {
          onAttrArrayQuoteClose(
            tag.attrArray,
            tag.attrExprDepth,
            closedQuote,
            i,
          )
        } else if (mode === 'code') {
          const top = topFrame(stack)
          if (
            top?.kind === 'brace' &&
            top.isJsxExpr &&
            top.directLiteralState === 'open'
          ) {
            top.directLiteralState = 'closed'
          }
        }
      }
      continue
    }

    // Mode 1: Inside JSX opening or closing tag (`<Slider min={1} ...>`).
    if (mode === 'jsx-tag' && tag) {
      if (tag.isClosing) {
        if (ch === '>') {
          const closingName = tag.tagName.trim()
          for (let j = stack.length - 1; j >= 0; j--) {
            const frame = stack[j]!
            if (
              frame.kind === 'jsx' &&
              ((frame.isFragment && closingName === '') ||
                frame.tagName === closingName)
            ) {
              stack.splice(j, 1)
              break
            }
          }
          tag = null
          const parent = topFrame(stack)
          mode = parent?.kind === 'jsx' ? 'jsx-children' : 'code'
          if (mode === 'code') prevCodeToken = 'JSX'
          continue
        }
        if (!isWhitespace(ch)) {
          tag.tagName += ch
        }
        continue
      }

      // Opening tag attribute quoted string (`label="..."`).
      if (tag.attrQuote !== null) {
        if (ch === '\\') {
          i++
          continue
        }
        if (ch === tag.attrQuote) {
          tag.attrQuote = null
          tag.awaitingAttrValue = false
          tag.attrCount++
          tag.lastSafeAttrEnd = i + 1
        }
        continue
      }

      // Opening tag attribute expression (`min={...}` or `options={[...]}`).
      if (tag.inAttrExpr) {
        if (ch === '/' && next === '/') {
          comment = 'line'
          i++
          continue
        }
        if (ch === '/' && next === '*') {
          comment = 'block'
          i++
          continue
        }
        if (ch === '"' || ch === "'" || ch === '`') {
          onAttrArrayQuoteOpen(tag.attrArray, tag.attrExprDepth, ch)
          quote = ch
          continue
        }
        if (advanceAttrArrayChar(tag.attrArray, ch, i, tag.attrExprDepth)) {
          continue
        }
        if (ch === '{') {
          tag.attrExprDepth++
          continue
        }
        if (ch === '}') {
          tag.attrExprDepth--
          if (
            tag.attrTemplateDepths.length > 0 &&
            tag.attrTemplateDepths[tag.attrTemplateDepths.length - 1] ===
              tag.attrExprDepth
          ) {
            tag.attrTemplateDepths.pop()
            quote = '`'
            continue
          }
          if (tag.attrExprDepth === 0) {
            tag.inAttrExpr = false
            tag.awaitingAttrValue = false
            tag.attrCount++
            tag.lastSafeAttrEnd = i + 1
            resetAttrArrayTracker(tag.attrArray)
          }
        }
        continue
      }

      // Still reading tag name (`<Stack` or `<>`).
      if (!tag.nameDone) {
        if (tag.tagName === '' && ch === '>') {
          // Fragment opening `<>`
          stack.push({
            kind: 'jsx',
            tagName: '',
            isFragment: true,
            openStart: tag.tagStart,
          })
          markCompletedJsxOnAncestorExpr(stack)
          tag = null
          mode = 'jsx-children'
          continue
        }
        if (JSX_TAG_CHAR_RE.test(ch)) {
          tag.tagName += ch
          continue
        }
        tag.nameDone = true
        tag.lastSafeAttrEnd = i
      }

      // Self-closing `/>`.
      if (ch === '/' && next === '>') {
        markCompletedJsxOnAncestorExpr(stack)
        tag = null
        i++
        const parent = topFrame(stack)
        mode = parent?.kind === 'jsx' ? 'jsx-children' : 'code'
        if (mode === 'code') prevCodeToken = 'JSX'
        continue
      }

      // Tag end `>`.
      if (ch === '>') {
        stack.push({
          kind: 'jsx',
          tagName: tag.tagName,
          isFragment: false,
          openStart: tag.tagStart,
        })
        markCompletedJsxOnAncestorExpr(stack)
        tag = null
        mode = 'jsx-children'
        continue
      }

      if (isWhitespace(ch)) {
        // Complete boolean shorthand attribute (`<Table sortable `) when whitespace follows an identifier.
        if (!tag.awaitingAttrValue && tag.lastSafeAttrEnd < i) {
          const between = source.slice(tag.lastSafeAttrEnd, i).trim()
          if (
            between.length > 0 &&
            /^[A-Za-z_$][A-Za-z0-9_$-]*$/.test(between)
          ) {
            tag.attrCount++
            tag.lastSafeAttrEnd = i
          }
        }
        continue
      }

      if (ch === '=') {
        tag.awaitingAttrValue = true
        continue
      }

      if (tag.awaitingAttrValue) {
        if (ch === '"' || ch === "'") {
          tag.attrQuote = ch
          continue
        }
        if (ch === '{') {
          tag.inAttrExpr = true
          tag.attrExprDepth = 1
          resetAttrArrayTracker(tag.attrArray)
          continue
        }
      } else if (ch === '{') {
        // Spread attribute `{...props}`
        tag.inAttrExpr = true
        tag.attrExprDepth = 1
        resetAttrArrayTracker(tag.attrArray, 'invalid')
        continue
      }
      continue
    }

    // Mode 2: Inside JSX children (`<Stack> ... </Stack>`).
    if (mode === 'jsx-children') {
      if (ch === '<') {
        if (next === '/') {
          tag = createOpenTag(i, true)
          mode = 'jsx-tag'
          i++
          continue
        }
        if (next === '>' || JSX_TAG_START_RE.test(next) || next === '') {
          sawAnyJsx = true
          tag = createOpenTag(i, false)
          mode = 'jsx-tag'
          continue
        }
      }
      if (ch === '{') {
        stack.push({
          kind: 'brace',
          start: i,
          isJsxExpr: true,
          isTemplateExpr: false,
          hasCompletedJsx: false,
          directLiteralState: 'before',
        })
        mode = 'code'
        prevCodeToken = '{'
      }
      continue
    }

    // Mode 3: Normal JS/TS code (top-level or inside `{...}` JSX expression).
    if (ch === '/' && next === '/') {
      invalidateDirectLiteral(stack)
      comment = 'line'
      i++
      continue
    }
    if (ch === '/' && next === '*') {
      invalidateDirectLiteral(stack)
      comment = 'block'
      i++
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const top = topFrame(stack)
      if (top?.kind === 'brace' && top.isJsxExpr) {
        top.directLiteralState =
          top.directLiteralState === 'before' ? 'open' : 'invalid'
      }
      quote = ch
      continue
    }
    if (isWhitespace(ch)) continue

    if (ch === '}') {
      const top = topFrame(stack)
      if (top?.kind === 'brace') {
        stack.pop()
        if (top.isTemplateExpr) {
          quote = '`'
          continue
        }
        if (top.isJsxExpr) {
          mode = 'jsx-children'
          continue
        }
      }
      prevCodeToken = '}'
      continue
    }

    invalidateDirectLiteral(stack)

    if (
      ch === '<' &&
      canStartJsxAfterToken(prevCodeToken) &&
      (next === '>' || JSX_TAG_START_RE.test(next))
    ) {
      sawAnyJsx = true
      tag = createOpenTag(i, false)
      mode = 'jsx-tag'
      continue
    }

    if (ch === '(') {
      stack.push({ kind: 'paren', start: i })
      prevCodeToken = '('
      continue
    }
    if (ch === ')') {
      if (topFrame(stack)?.kind === 'paren') stack.pop()
      prevCodeToken = ')'
      continue
    }
    if (ch === '[') {
      stack.push({ kind: 'bracket', start: i })
      prevCodeToken = '['
      continue
    }
    if (ch === ']') {
      if (topFrame(stack)?.kind === 'bracket') stack.pop()
      prevCodeToken = ']'
      continue
    }
    if (ch === '{') {
      stack.push({
        kind: 'brace',
        start: i,
        isJsxExpr: false,
        isTemplateExpr: false,
        hasCompletedJsx: false,
        directLiteralState: 'invalid',
      })
      prevCodeToken = '{'
      continue
    }

    const { token, end } = readCodeToken(source, i)
    prevCodeToken = token
    i = end
  }

  // Still streaming setup statements before any JSX element has opened.
  if (!sawAnyJsx) {
    return { status: 'pending', source, autoClosedCount: 0 }
  }

  let patched = source
  let autoClosedCount = 0

  // Step 1: Resolve any incomplete JSX opening/closing tag at EOF.
  if (mode === 'jsx-tag' && tag) {
    if (
      !tag.isClosing &&
      tag.nameDone &&
      tag.inAttrExpr &&
      tag.attrArray.state === 'open' &&
      tag.attrArray.lastCompleteItemEnd > tag.attrArray.start
    ) {
      // Incrementally close partial array literal props (`options={[item1, item2` -> `options={[item1, item2]} />`).
      patched = `${patched.slice(0, tag.attrArray.lastCompleteItemEnd)}]} />`
      autoClosedCount += 3
      markCompletedJsxOnAncestorExpr(stack)
      comment = null
      quote = null
    } else if (
      !tag.isClosing &&
      tag.nameDone &&
      tag.inAttrExpr &&
      tag.attrArray.state === 'closed' &&
      tag.attrArray.closeEnd > tag.attrArray.start
    ) {
      patched = `${patched.slice(0, tag.attrArray.closeEnd)}} />`
      autoClosedCount += 2
      markCompletedJsxOnAncestorExpr(stack)
      comment = null
      quote = null
    } else if (!tag.isClosing && tag.nameDone && tag.attrCount > 0) {
      // Preserve completed attributes and strip trailing partial attribute (e.g. `<Slider min={1} ma` -> `<Slider min={1} />`).
      patched = `${patched.slice(0, tag.lastSafeAttrEnd)} />`
      autoClosedCount++
      markCompletedJsxOnAncestorExpr(stack)
      comment = null
      quote = null
    } else {
      // Truncate incomplete tag name, incomplete closing tag, or tag with zero completed attributes.
      patched = patched.slice(0, tag.tagStart)
      comment = null
      quote = null
    }
  } else {
    // Step 2: Close active comments or truncate dangling unclosed JSX expression containers.
    if (comment === 'block') {
      patched += ' */'
      autoClosedCount++
    } else if (comment === 'line') {
      patched += '\n'
    }
  }

  // Step 3: Resolve unclosed JSX `{expr` containers:
  // - Case A: Direct string/template literal (`<Markdown>{`...` / `{"..."`) closes synthetically so prose streams progressively.
  // - Case B: Unclosed `${...` interpolation inside a direct template literal truncates back to `${` and closes `` `}` ``.
  // - Case C: Any other incomplete JSX expression (or dangling operator) drops cleanly to `{`.
  while (stack.length > 0) {
    const top = topFrame(stack)!
    if (top.kind === 'brace' && top.isJsxExpr) {
      if (top.directLiteralState === 'open' && quote !== null) {
        patched = `${sanitizeTrailingLiteralEscape(patched)}${quote}}`
        stack.pop()
        quote = null
        autoClosedCount += 2
        continue
      }
      if (top.directLiteralState === 'closed' && quote === null) {
        patched += '}'
        stack.pop()
        autoClosedCount++
        continue
      }
      const inner = patched.slice(top.start + 1)
      if (!top.hasCompletedJsx || endsWithDanglingOperator(inner)) {
        patched = patched.slice(0, top.start)
        stack.pop()
        quote = null
        continue
      }
    }
    // Unwind nested frames inside an unclosed jsxExpr (Case B template interpolation or Case C incomplete JS).
    const jsxExprIdx = stack.findLastIndex(
      (frame) => frame.kind === 'brace' && frame.isJsxExpr,
    )
    if (jsxExprIdx >= 0) {
      const exprFrame = stack[jsxExprIdx]!
      if (exprFrame.kind === 'brace') {
        const nextFrame = stack[jsxExprIdx + 1]
        if (
          exprFrame.directLiteralState === 'open' &&
          nextFrame?.kind === 'brace' &&
          nextFrame.isTemplateExpr
        ) {
          patched = `${sanitizeTrailingLiteralEscape(patched.slice(0, nextFrame.start))}\`}`
          stack.splice(jsxExprIdx)
          quote = null
          autoClosedCount += 2
          continue
        }
        if (
          !exprFrame.hasCompletedJsx &&
          (quote !== null ||
            top.kind === 'paren' ||
            top.kind === 'bracket' ||
            top.kind === 'brace')
        ) {
          patched = patched.slice(0, exprFrame.start)
          stack.splice(jsxExprIdx)
          quote = null
          continue
        }
      }
    }
    break
  }

  // Step 3b: If any unclosed `${...` template interpolation remains on the stack
  // (e.g. inside a non-direct JSX expression that already has completed JSX),
  // truncate back to the outermost remaining `${` and close its enclosing template literal.
  const remainingTemplateIdx = stack.findIndex(
    (frame) => frame.kind === 'brace' && frame.isTemplateExpr,
  )
  if (remainingTemplateIdx >= 0) {
    const templateFrame = stack[remainingTemplateIdx]!
    if (templateFrame.kind === 'brace') {
      patched = `${sanitizeTrailingLiteralEscape(patched.slice(0, templateFrame.start))}\``
      stack.splice(remainingTemplateIdx)
      quote = null
      autoClosedCount++
    }
  }

  // Close any remaining unclosed quote if outside truncated jsxExpr.
  if (quote !== null) {
    patched = `${sanitizeTrailingLiteralEscape(patched)}${quote}`
    autoClosedCount++
  }

  // Step 4: Close all remaining open JSX tags and outer JS delimiters in LIFO order.
  while (stack.length > 0) {
    const frame = stack.pop()!
    if (frame.kind === 'jsx') {
      patched += frame.isFragment ? '</>' : `</${frame.tagName}>`
    } else if (frame.kind === 'paren') {
      patched += ')'
    } else if (frame.kind === 'bracket') {
      patched += ']'
    } else {
      patched += '}'
    }
    autoClosedCount++
  }

  return {
    status: 'ready',
    source: patched,
    autoClosedCount,
  }
}
