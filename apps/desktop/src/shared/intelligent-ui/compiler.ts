/**
 * Host-side streaming JSX/TS compiler for Vela Intelligent UI.
 *
 * Pipeline:
 * 1. Size guard + optional fence stripping.
 * 2. Token-aware static security check (rejects `import`, `eval`, `Function`,
 *    `__proto__`, `.constructor` / `['constructor']` escapes, and prototype mutation).
 * 3. Streaming JSX auto-closer when `streaming === true`.
 * 4. Dual-entry normalization (shorthand body + `export default` components).
 * 5. Offline `sucrase` transpilation (`jsxRuntime: 'classic'`, pragma `__h` / `__Frag`)
 *    followed by a post-transpile static security re-check.
 */

import { transform } from 'sucrase'
import { autoCloseStreamingJsx } from './auto-close.ts'
import { normalizePtySoftWrappedStrings } from './jsx-lex.ts'
import { type MdxTextPart, scanVelaMdx } from './mdx-scanner.ts'
import {
  VELA_UI_LIMITS,
  type VelaUiCompileMode,
  type VelaUiCompileResult,
  type VelaUiError,
} from './types.ts'

export type CompileIntelligentUiOptions = {
  readonly streaming?: boolean
  readonly mode?: VelaUiCompileMode
  readonly ptySoftWrap?: boolean
}

const FENCE_OPEN_RE = /^\s*```(?:vela-ui|jsx|tsx)?\s*\r?\n/i
const FENCE_CLOSE_RE = /\r?\n```\s*$/
const IDENT_START_RE = /[A-Za-z_$]/
const IDENT_CHAR_RE = /[A-Za-z0-9_$]/

const FORBIDDEN_COMPUTED_KEYS = new Set(['__proto__', 'constructor'])
const FORBIDDEN_MEMBER_PROPS = new Set(['__proto__', 'constructor'])
const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'yield',
  'await',
  'typeof',
  'void',
  'in',
  'of',
  'delete',
  'new',
  'else',
  'do',
  'instanceof',
])

const STMT_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with'])

type CodeToken = {
  readonly kind: 'ident' | 'string' | 'number' | 'regex' | 'punct'
  readonly value: string
  readonly line: number
}

function canStartRegexAfter(prev: CodeToken | undefined): boolean {
  if (!prev) return true
  if (prev.kind === 'ident') return REGEX_PREFIX_KEYWORDS.has(prev.value)
  if (prev.kind === 'punct') {
    return (
      prev.value !== ')' &&
      prev.value !== ']' &&
      prev.value !== '++' &&
      prev.value !== '--'
    )
  }
  return false
}

function stripOuterFence(raw: string): string {
  if (!FENCE_OPEN_RE.test(raw)) return raw
  return raw.replace(FENCE_OPEN_RE, '').replace(FENCE_CLOSE_RE, '')
}

/**
 * Lightweight JS/JSX code tokenizer that skips comments and JSX text children
 * so static security checks never false-positive on prose inside `<Text>...</Text>`.
 */
function tokenizeForSecurityCheck(source: string): CodeToken[] {
  const tokens: CodeToken[] = []
  const len = source.length
  let line = 1
  const templateBraceDepths: number[] = []
  const parenIsStmtHeader: boolean[] = []
  let braceDepth = 0

  const scanTemplateChunk = (startIdx: number): number => {
    let i = startIdx
    let value = ''
    const startLine = line
    while (i < len) {
      const c = source[i]!
      if (c === '\\' && i + 1 < len) {
        value += source[i + 1]!
        if (source[i + 1] === '\n') line++
        i += 2
        continue
      }
      if (c === '`') {
        tokens.push({ kind: 'string', value, line: startLine })
        return i
      }
      if (c === '$' && i + 1 < len && source[i + 1] === '{') {
        tokens.push({ kind: 'string', value, line: startLine })
        templateBraceDepths.push(braceDepth)
        braceDepth++
        tokens.push({ kind: 'punct', value: '${', line })
        return i + 1
      }
      if (c === '\n') line++
      value += c
      i++
    }
    tokens.push({ kind: 'string', value, line: startLine })
    return i
  }

  for (let i = 0; i < len; i++) {
    const ch = source[i]!
    const next = i + 1 < len ? source[i + 1]! : ''

    if (ch === '\n') {
      line++
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') continue

    // Line comment
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i++
      if (i < len && source[i] === '\n') line++
      continue
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line++
        i++
      }
      i++
      continue
    }

    // Regex literal when `/` appears in expression-start position (prevents `/'/` smuggling).
    if (ch === '/' && canStartRegexAfter(tokens[tokens.length - 1])) {
      const startLine = line
      let j = i + 1
      let inClass = false
      let closed = false
      while (j < len) {
        const rc = source[j]!
        if (rc === '\n' || rc === '\r') break
        if (rc === '\\' && j + 1 < len) {
          j += 2
          continue
        }
        if (rc === '[') {
          inClass = true
          j++
          continue
        }
        if (rc === ']' && inClass) {
          inClass = false
          j++
          continue
        }
        if (rc === '/' && !inClass) {
          closed = true
          j++
          while (j < len && /[a-zA-Z]/.test(source[j]!)) j++
          break
        }
        j++
      }
      if (closed) {
        tokens.push({
          kind: 'regex',
          value: source.slice(i, j),
          line: startLine,
        })
        i = j - 1
        continue
      }
    }

    // Numeric literal so `10 / 2` is always division, never a regex literal.
    if (ch >= '0' && ch <= '9') {
      let end = i + 1
      while (end < len && /[0-9a-zA-Z_.]/.test(source[end]!)) end++
      tokens.push({ kind: 'number', value: source.slice(i, end), line })
      i = end - 1
      continue
    }

    // Template literal with nested `${...}` expression tokenization.
    if (ch === '`') {
      i = scanTemplateChunk(i + 1)
      continue
    }

    // Single or double quoted string literal.
    if (ch === '"' || ch === "'") {
      const q = ch
      let value = ''
      const startLine = line
      i++
      while (i < len && source[i] !== q) {
        if (source[i] === '\\' && i + 1 < len) {
          value += source[i + 1]!
          if (source[i + 1] === '\n') line++
          i += 2
          continue
        }
        if (source[i] === '\n') line++
        value += source[i]!
        i++
      }
      tokens.push({ kind: 'string', value, line: startLine })
      continue
    }

    if (ch === '{') {
      braceDepth++
      tokens.push({ kind: 'punct', value: '{', line })
      continue
    }

    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      tokens.push({ kind: 'punct', value: '}', line })
      if (
        templateBraceDepths.length > 0 &&
        templateBraceDepths[templateBraceDepths.length - 1] === braceDepth
      ) {
        templateBraceDepths.pop()
        i = scanTemplateChunk(i + 1)
      }
      continue
    }

    if (IDENT_START_RE.test(ch)) {
      let end = i + 1
      while (end < len && IDENT_CHAR_RE.test(source[end]!)) end++
      tokens.push({ kind: 'ident', value: source.slice(i, end), line })
      i = end - 1
      continue
    }

    if (
      (ch === '?' && next === '.') ||
      (ch === '=' && next === '>') ||
      (ch === '+' && next === '+') ||
      (ch === '-' && next === '-')
    ) {
      tokens.push({ kind: 'punct', value: ch + next, line })
      i++
      continue
    }

    if (ch === '(') {
      const prevTok = tokens[tokens.length - 1]
      parenIsStmtHeader.push(
        Boolean(
          prevTok?.kind === 'ident' && STMT_HEADER_KEYWORDS.has(prevTok.value),
        ),
      )
      tokens.push({ kind: 'punct', value: '(', line })
      continue
    }

    if (ch === ')') {
      const isStmtHeader = parenIsStmtHeader.pop() === true
      tokens.push({
        kind: 'punct',
        value: isStmtHeader ? ')stmt' : ')',
        line,
      })
      continue
    }

    tokens.push({ kind: 'punct', value: ch, line })
  }

  return tokens
}

function findSecurityViolation(source: string): VelaUiError | null {
  const tokens = tokenizeForSecurityCheck(source)
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!
    const prev = i > 0 ? tokens[i - 1] : undefined
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined
    const next2 = i + 2 < tokens.length ? tokens[i + 2] : undefined

    // Block static `import ...` and dynamic `import(...)` (not property accesses like `obj.import`).
    if (
      tok.kind === 'ident' &&
      tok.value === 'import' &&
      prev?.value !== '.' &&
      prev?.value !== '?.' &&
      next?.value !== ':'
    ) {
      return {
        code: 'security_error',
        message: 'Imports are not allowed inside Intelligent UI blocks.',
        line: tok.line,
      }
    }

    // Block `export ... from '...'` re-exports.
    if (
      tok.kind === 'ident' &&
      tok.value === 'export' &&
      prev?.value !== '.' &&
      prev?.value !== '?.' &&
      next?.value !== 'default'
    ) {
      return {
        code: 'security_error',
        message:
          'Only `export default` or a shorthand component body is supported.',
        line: tok.line,
      }
    }

    // Block `__proto__` identifier or property access anywhere in code.
    if (tok.kind === 'ident' && tok.value === '__proto__') {
      return {
        code: 'security_error',
        message: 'Prototype access (`__proto__`) is blocked in the sandbox.',
        line: tok.line,
      }
    }

    // Block `.constructor` / `?.constructor` escape paths.
    if (
      (tok.value === '.' || tok.value === '?.') &&
      next?.kind === 'ident' &&
      FORBIDDEN_MEMBER_PROPS.has(next.value)
    ) {
      return {
        code: 'security_error',
        message: `Property access \`.${next.value}\` is blocked in the sandbox.`,
        line: next.line,
      }
    }

    // Block computed bracket access `['constructor']` / `['__proto__']`.
    if (
      tok.value === '[' &&
      next?.kind === 'string' &&
      FORBIDDEN_COMPUTED_KEYS.has(next.value) &&
      next2?.value === ']'
    ) {
      return {
        code: 'security_error',
        message: `Computed access \`[${JSON.stringify(next.value)}]\` is blocked in the sandbox.`,
        line: next.line,
      }
    }

    // Block `eval(...)` and `Function(...)` / `new Function(...)`.
    if (
      tok.kind === 'ident' &&
      (tok.value === 'eval' || tok.value === 'Function') &&
      prev?.value !== '.' &&
      prev?.value !== '?.' &&
      (next?.value === '(' || prev?.value === 'new')
    ) {
      return {
        code: 'security_error',
        message: `Dynamic code execution (\`${tok.value}\`) is disabled in the sandbox.`,
        line: tok.line,
      }
    }

    // Block `Object.setPrototypeOf`, `Reflect.setPrototypeOf`, `Reflect.construct`.
    if (
      tok.kind === 'ident' &&
      (tok.value === 'Object' || tok.value === 'Reflect') &&
      (next?.value === '.' || next?.value === '?.') &&
      next2?.kind === 'ident' &&
      (next2.value === 'setPrototypeOf' || next2.value === 'construct')
    ) {
      return {
        code: 'security_error',
        message: `\`${tok.value}.${next2.value}\` is disabled in the sandbox.`,
        line: next2.line,
      }
    }
  }
  return null
}

/**
 * Normalizes both shorthand bodies (`const [x, setX] = useState(1); return (<Stack/>)`)
 * and `export default` components into a factory body that returns the render function.
 */
function normalizeEntrySource(source: string): {
  readonly wrapped: string
  readonly lineOffset: number
} {
  // Check for top-level `export default` outside comments/strings.
  const exportDefaultNamed =
    /(^|[\r\n;]\s*)export\s+default\s+function\s+([A-Za-z_$][A-Za-z0-9_$]*)/
  const namedMatch = exportDefaultNamed.exec(source)
  if (namedMatch) {
    const fnName = namedMatch[2]!
    const rewritten = source.replace(exportDefaultNamed, `$1function ${fnName}`)
    return {
      wrapped: `${rewritten}\nreturn ${fnName};\n`,
      lineOffset: 0,
    }
  }

  const exportDefaultAny = /(^|[\r\n;]\s*)export\s+default\b/
  if (exportDefaultAny.test(source)) {
    const rewritten = source.replace(
      exportDefaultAny,
      '$1const __VelaDefault = ',
    )
    return {
      wrapped: `${rewritten}\nreturn __VelaDefault;\n`,
      lineOffset: 0,
    }
  }

  const trimmed = source.trimStart()
  if (trimmed.startsWith('<')) {
    return {
      wrapped: `function __VelaUI() {\nreturn (\n${source}\n);\n}\nreturn __VelaUI;\n`,
      lineOffset: 2,
    }
  }

  return {
    wrapped: `function __VelaUI() {\n${source}\n}\nreturn __VelaUI;\n`,
    lineOffset: 1,
  }
}

function extractSucraseLoc(
  error: unknown,
  lineOffset: number,
): { line?: number; column?: number } {
  if (typeof error !== 'object' || error === null || !('loc' in error)) {
    return {}
  }
  const loc = (error as { loc?: unknown }).loc
  if (typeof loc !== 'object' || loc === null) return {}
  const rawLine =
    'line' in loc && typeof (loc as { line?: unknown }).line === 'number'
      ? (loc as { line: number }).line
      : undefined
  const column =
    'column' in loc && typeof (loc as { column?: unknown }).column === 'number'
      ? (loc as { column: number }).column
      : undefined
  const line =
    rawLine !== undefined ? Math.max(1, rawLine - lineOffset) : undefined
  return {
    ...(line !== undefined ? { line } : {}),
    ...(column !== undefined ? { column } : {}),
  }
}

function buildReactiveMarkdownExpr(
  key: string,
  parts: readonly MdxTextPart[],
): { readonly expr: string; readonly securityError?: VelaUiError } {
  const args: string[] = []
  for (const part of parts) {
    if (part.kind === 'text') {
      args.push(JSON.stringify(part.value))
      continue
    }
    const secErr = findSecurityViolation(part.code)
    if (secErr) return { expr: '', securityError: secErr }
    // Defense-in-depth: if an inline prose brace still fails Sucrase syntax
    // transpilation, degrade only that brace to literal text rather than
    // failing the entire MDX message.
    try {
      transform(`const __velaExpr = (${part.code}\n);`, {
        transforms: ['typescript', 'jsx'],
        jsxRuntime: 'classic',
        jsxPragma: '__h',
        jsxFragmentPragma: '__Frag',
        production: true,
        filePath: 'vela-expr.tsx',
      })
      args.push(`() => (${part.code}\n)`)
    } catch {
      args.push(JSON.stringify(`{${part.code}}`))
    }
  }
  return {
    expr: `__velaSafe(() => __h(Markdown, { key: ${JSON.stringify(key)} }, __velaText(${args.join(', ')})), null)`,
  }
}

function assembleMdxComponentSource(
  hoistedJsBlocks: readonly string[],
  visualExprs: readonly string[],
): string {
  const jsSection =
    hoistedJsBlocks.length > 0 ? `${hoistedJsBlocks.join('\n;\n')}\n;\n` : ''
  const childrenSection = visualExprs.join(',\n    ')
  return [
    'function __VelaMdx() {',
    jsSection,
    '  return __h(Stack, { gap: "md", __mdxRoot: true },',
    `    ${childrenSection}`,
    '  );',
    '}',
    'return __VelaMdx;',
    '',
  ].join('\n')
}

function transpileAndCheck(
  wrapped: string,
  lineOffset: number,
  autoClosedCount: number,
  elapsed: () => number,
): VelaUiCompileResult {
  let transpiledCode: string
  try {
    const result = transform(wrapped, {
      transforms: ['typescript', 'jsx'],
      jsxRuntime: 'classic',
      jsxPragma: '__h',
      jsxFragmentPragma: '__Frag',
      production: true,
      filePath: 'vela-ui.tsx',
    })
    transpiledCode = result.code
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const loc = extractSucraseLoc(error, lineOffset)
    return {
      status: 'error',
      error: {
        code: 'compile_error',
        message,
        ...loc,
      },
      autoClosedCount,
      compileMs: elapsed(),
    }
  }

  // Run security scan on transpiled JS so JSX text children are already string literals
  // (preventing false positives on prose like `<Text>import data</Text>`) while still
  // catching TS-disguised `import`, `eval`, `Function`, `__proto__`, and `.constructor`.
  const violation = findSecurityViolation(transpiledCode)
  if (violation) {
    return {
      status: 'error',
      error: {
        ...violation,
        ...(violation.line !== undefined
          ? { line: Math.max(1, violation.line - lineOffset) }
          : {}),
      },
      autoClosedCount,
      compileMs: elapsed(),
    }
  }

  return {
    status: 'ok',
    code: transpiledCode,
    autoClosedCount,
    compileMs: elapsed(),
  }
}

function emptySourceResult(
  streaming: boolean,
  elapsed: () => number,
): VelaUiCompileResult {
  return streaming
    ? { status: 'pending', autoClosedCount: 0, compileMs: elapsed() }
    : {
        status: 'error',
        error: {
          code: 'compile_error',
          message: 'Intelligent UI block is empty.',
        },
        autoClosedCount: 0,
        compileMs: elapsed(),
      }
}

function compileMdxMode(
  rawSource: string,
  streaming: boolean,
  ptySoftWrap: boolean,
  elapsed: () => number,
): VelaUiCompileResult {
  if (rawSource.trim().length === 0) {
    return emptySourceResult(streaming, elapsed)
  }

  const scanned = scanVelaMdx(rawSource, { streaming })
  if (!streaming && scanned.hasUnclosedTailJs) {
    return {
      status: 'error',
      error: {
        code: 'compile_error',
        message: 'Unclosed <vela-js> block.',
      },
      autoClosedCount: 0,
      compileMs: elapsed(),
    }
  }

  const hoistedJsBlocks: string[] = []
  const visualExprs: string[] = []
  let autoClosedCount = 0
  let tailIsUnclosedJsx = false

  for (let i = 0; i < scanned.segments.length; i++) {
    const seg = scanned.segments[i]!
    if (seg.kind === 'js-block') {
      if (!seg.closed) continue
      const normalizedJs = ptySoftWrap
        ? normalizePtySoftWrappedStrings(seg.code)
        : seg.code
      if (normalizedJs.trim().length > 0) {
        // Pre-transpile security check catches unused `import ...` statements
        // before Sucrase's TypeScript transform elides unused imports.
        const jsViolation = findSecurityViolation(normalizedJs)
        if (jsViolation) {
          return {
            status: 'error',
            error: jsViolation,
            autoClosedCount,
            compileMs: elapsed(),
          }
        }
        hoistedJsBlocks.push(normalizedJs)
      }
      continue
    }

    if (seg.kind === 'static-markdown') {
      if (seg.markdown.trim().length === 0) continue
      const key = `mdx_${i}`
      visualExprs.push(
        `__velaSafe(() => __h(Markdown, { key: ${JSON.stringify(key)} }, ${JSON.stringify(seg.markdown)}), null)`,
      )
      continue
    }

    if (seg.kind === 'reactive-markdown') {
      const key = `mdx_${i}`
      const built = buildReactiveMarkdownExpr(key, seg.parts)
      if (built.securityError) {
        return {
          status: 'error',
          error: built.securityError,
          autoClosedCount,
          compileMs: elapsed(),
        }
      }
      visualExprs.push(built.expr)
      continue
    }

    // `jsx-block`
    let jsxSource = seg.code
    if (streaming && !seg.closed) {
      const auto = autoCloseStreamingJsx(seg.code, { ptySoftWrap })
      if (auto.status === 'pending' || auto.source.trim().length === 0) {
        continue
      }
      jsxSource = auto.source
      autoClosedCount += auto.autoClosedCount
      if (i === scanned.segments.length - 1) tailIsUnclosedJsx = true
    } else if (ptySoftWrap) {
      jsxSource = normalizePtySoftWrappedStrings(seg.code)
    }

    if (jsxSource.trim().length === 0) continue
    visualExprs.push(`__velaSafe(() => (\n${jsxSource}\n), null)`)
  }

  if (visualExprs.length === 0) {
    return streaming
      ? { status: 'pending', autoClosedCount, compileMs: elapsed() }
      : {
          status: 'error',
          error: {
            code: 'compile_error',
            message:
              'Intelligent UI MDX message produced no renderable content.',
          },
          autoClosedCount,
          compileMs: elapsed(),
        }
  }

  const wrapped = assembleMdxComponentSource(hoistedJsBlocks, visualExprs)
  const firstAttempt = transpileAndCheck(wrapped, 1, autoClosedCount, elapsed)

  // During streaming, if an unclosed trailing JSX block still fails syntax
  // transpilation (never security_error), drop only that incomplete tail block
  // so all already-received Markdown and controls stay live.
  if (
    streaming &&
    tailIsUnclosedJsx &&
    firstAttempt.status === 'error' &&
    firstAttempt.error.code === 'compile_error' &&
    visualExprs.length > 1
  ) {
    const trimmedWrapped = assembleMdxComponentSource(
      hoistedJsBlocks,
      visualExprs.slice(0, -1),
    )
    return transpileAndCheck(trimmedWrapped, 1, autoClosedCount, elapsed)
  }

  return firstAttempt
}

/**
 * Compiles `vela-ui` JSX/TS source (or full-message MDX when `mode: 'mdx'`)
 * into an ES2023 function-factory body suitable for both Desktop QuickJS-NG
 * and iOS 26 JavaScriptCore sandboxes.
 */
export function compileIntelligentUi(
  rawSource: string,
  options: CompileIntelligentUiOptions = {},
): VelaUiCompileResult {
  const started = performance.now()
  const elapsed = () => Math.round((performance.now() - started) * 100) / 100
  const streaming = options.streaming === true
  const mode = options.mode ?? 'fenced'
  const ptySoftWrap = options.ptySoftWrap === true

  const byteLen = new TextEncoder().encode(rawSource).byteLength
  if (byteLen > VELA_UI_LIMITS.maxSourceBytes) {
    return {
      status: 'error',
      error: {
        code: 'compile_error',
        message: `Source exceeds maximum size of ${VELA_UI_LIMITS.maxSourceBytes} bytes.`,
      },
      autoClosedCount: 0,
      compileMs: elapsed(),
    }
  }

  if (mode === 'mdx') {
    return compileMdxMode(rawSource, streaming, ptySoftWrap, elapsed)
  }

  const cleaned = stripOuterFence(rawSource)
  if (cleaned.trim().length === 0) {
    return emptySourceResult(streaming, elapsed)
  }

  let effectiveSource = cleaned
  let autoClosedCount = 0

  if (streaming) {
    const auto = autoCloseStreamingJsx(cleaned, { ptySoftWrap })
    if (auto.status === 'pending') {
      return { status: 'pending', autoClosedCount: 0, compileMs: elapsed() }
    }
    effectiveSource = auto.source
    autoClosedCount = auto.autoClosedCount
  } else if (ptySoftWrap) {
    effectiveSource = normalizePtySoftWrappedStrings(cleaned)
  }

  const { wrapped, lineOffset } = normalizeEntrySource(effectiveSource)
  return transpileAndCheck(wrapped, lineOffset, autoClosedCount, elapsed)
}
