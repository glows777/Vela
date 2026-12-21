/**
 * Streaming JSX/TS auto-closer for Vela Intelligent UI.
 *
 * Pure TypeScript with zero DOM or Node dependencies so Desktop main,
 * Mobile Bridge, and unit tests share identical streaming behavior.
 */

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
  attrQuote: '"' | "'" | null
  readonly isClosing: boolean
}

const IDENT_START_RE = /[A-Za-z_$]/
const IDENT_CHAR_RE = /[A-Za-z0-9_$-]/
const JSX_TAG_START_RE = /[A-Z]/
const JSX_TAG_CHAR_RE = /[A-Za-z0-9_.]/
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

function isWhitespace(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r'
}

function canStartJsxAfterToken(prevToken: string): boolean {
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

/**
 * Balances incomplete JSX tags, expressions, strings, and outer delimiters so
 * streaming `vela-ui` chunks can compile incrementally without flashing errors.
 */
export function autoCloseStreamingJsx(source: string): AutoCloseResult {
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
          })
          prevCodeToken = '{'
        }
        i++
        continue
      }
      if (ch === quote) {
        quote = null
        prevCodeToken = 'LITERAL'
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

      // Opening tag attribute expression (`min={...}`).
      if (tag.inAttrExpr) {
        if (ch === '"' || ch === "'" || ch === '`') {
          quote = ch
          continue
        }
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
          continue
        }
      } else if (ch === '{') {
        // Spread attribute `{...props}`
        tag.inAttrExpr = true
        tag.attrExprDepth = 1
        continue
      }
      continue
    }

    // Mode 2: Inside JSX children (`<Stack> ... </Stack>`).
    if (mode === 'jsx-children') {
      if (ch === '<') {
        if (next === '/') {
          tag = {
            tagStart: i,
            tagName: '',
            nameDone: true,
            lastSafeAttrEnd: i,
            attrCount: 0,
            awaitingAttrValue: false,
            inAttrExpr: false,
            attrExprDepth: 0,
            attrTemplateDepths: [],
            attrQuote: null,
            isClosing: true,
          }
          mode = 'jsx-tag'
          i++
          continue
        }
        if (next === '>' || JSX_TAG_START_RE.test(next) || next === '') {
          sawAnyJsx = true
          tag = {
            tagStart: i,
            tagName: '',
            nameDone: false,
            lastSafeAttrEnd: i,
            attrCount: 0,
            awaitingAttrValue: false,
            inAttrExpr: false,
            attrExprDepth: 0,
            attrTemplateDepths: [],
            attrQuote: null,
            isClosing: false,
          }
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
        })
        mode = 'code'
        prevCodeToken = '{'
      }
      continue
    }

    // Mode 3: Normal JS/TS code (top-level or inside `{...}` JSX expression).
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
      quote = ch
      continue
    }
    if (isWhitespace(ch)) continue

    if (
      ch === '<' &&
      canStartJsxAfterToken(prevCodeToken) &&
      (next === '>' || JSX_TAG_START_RE.test(next))
    ) {
      sawAnyJsx = true
      tag = {
        tagStart: i,
        tagName: '',
        nameDone: false,
        lastSafeAttrEnd: i,
        attrCount: 0,
        awaitingAttrValue: false,
        inAttrExpr: false,
        attrExprDepth: 0,
        attrTemplateDepths: [],
        attrQuote: null,
        isClosing: false,
      }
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
      })
      prevCodeToken = '{'
      continue
    }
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

    if (IDENT_START_RE.test(ch)) {
      let end = i + 1
      while (end < len && IDENT_CHAR_RE.test(source[end]!)) end++
      prevCodeToken = source.slice(i, end)
      i = end - 1
      continue
    }

    if ((ch === '=' && next === '>') || (ch === '?' && next === '?')) {
      prevCodeToken = ch + next
      i++
      continue
    }

    prevCodeToken = ch
  }

  // Still streaming setup statements before any JSX element has opened.
  if (!sawAnyJsx) {
    return { status: 'pending', source, autoClosedCount: 0 }
  }

  let patched = source
  let autoClosedCount = 0

  // Step 1: Resolve any incomplete JSX opening/closing tag at EOF.
  if (mode === 'jsx-tag' && tag) {
    if (!tag.isClosing && tag.nameDone && tag.attrCount > 0) {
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

  // Step 3: If we ended inside an unclosed JSX `{expr` container with no completed JSX or dangling operator, drop that incomplete expression cleanly.
  while (stack.length > 0) {
    const top = topFrame(stack)!
    if (top.kind === 'brace' && top.isJsxExpr) {
      const inner = patched.slice(top.start + 1)
      if (!top.hasCompletedJsx || endsWithDanglingOperator(inner)) {
        patched = patched.slice(0, top.start)
        stack.pop()
        quote = null
        continue
      }
    }
    // Also unwind nested parens/brackets inside an unclosed jsxExpr that had no completed JSX.
    const jsxExprIdx = stack.findLastIndex(
      (frame) => frame.kind === 'brace' && frame.isJsxExpr,
    )
    if (jsxExprIdx >= 0) {
      const exprFrame = stack[jsxExprIdx]!
      if (
        exprFrame.kind === 'brace' &&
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
    break
  }

  // Close any remaining unclosed quote if outside truncated jsxExpr.
  if (quote !== null) {
    patched += quote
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
