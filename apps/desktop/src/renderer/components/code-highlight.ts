export type SyntaxTokenKind =
  | 'plain'
  | 'kw'
  | 'fn'
  | 'str'
  | 'num'
  | 'type'
  | 'cm'
  | 'op'

export interface SyntaxToken {
  kind: SyntaxTokenKind
  text: string
  offset: number
}

const MAX_HIGHLIGHT_CHARS = 100_000
const words = (list: string): ReadonlySet<string> => new Set(list.split(' '))
const OP_CHARS = '=+-*/%&|^!~<>?:.'

const KW = {
  js: words(
    'as async await break case catch class const continue debugger declare default delete do else enum export extends false finally for from function get if implements import in infer instanceof interface is keyof let new null of override private protected public readonly return satisfies set static super switch this throw true try type typeof undefined var void while with yield',
  ),
  go: words(
    'break case chan const continue default defer else fallthrough false for func go goto if import interface iota map nil package range return select struct switch true type var',
  ),
  rust: words(
    'as async await break const continue crate dyn else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while',
  ),
  py: words(
    'and as assert async await break case class continue def del elif else except False finally for from global if import in is lambda match None nonlocal not or pass raise return True try while with yield',
  ),
  sh: words(
    'case cd declare do done echo elif else esac eval exec exit export false fi for function if in local printf readonly return set shift source test then trap true unset until while',
  ),
  sql: words(
    'add all alter and as asc between by case check column commit constraint create cross default delete desc distinct drop else end exists explain false foreign from full group having if in index inner insert into is join key left like limit not null offset on or order outer primary references returning right rollback select set table then true union unique update using values view when where with',
  ),
  json: words('true false null'),
  yaml: words('true false null yes no ~'),
} as const

const TYPES = {
  js: words('any bigint boolean never number object string symbol unknown'),
  go: words(
    'any bool byte comparable complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr',
  ),
  rust: words(
    'bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize',
  ),
  py: words(
    'bool bytes dict float frozenset int list object set str tuple type',
  ),
  sql: words(
    'bigint blob boolean char date datetime decimal double float int integer json jsonb numeric real smallint text time timestamp uuid varchar',
  ),
  empty: new Set<string>(),
} as const

const isDigit = (c: number) => c >= 48 && c <= 57
const isHex = (c: number) =>
  isDigit(c) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
const isUpper = (c: number) => c >= 65 && c <= 90
const isIdentStart = (c: number) =>
  (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36
const isIdentPart = (c: number) => isIdentStart(c) || isDigit(c)
const isSpace = (c: number) => c === 32 || c === 9 || c === 13 || c === 10

function emitter() {
  const tokens: SyntaxToken[] = []
  return {
    tokens,
    push(kind: SyntaxTokenKind, text: string, offset: number) {
      if (!text) return
      const last = tokens.at(-1)
      if (last?.kind === kind && last.offset + last.text.length === offset) {
        last.text += text
      } else {
        tokens.push({ kind, text, offset })
      }
    },
  }
}

const lineEnd = (code: string, i: number) => {
  const end = code.indexOf('\n', i)
  return end === -1 ? code.length : end
}

const blockEnd = (code: string, i: number, close: string) => {
  const end = code.indexOf(close, i)
  return end === -1 ? code.length : end + close.length
}

const nextNonSpace = (code: string, start: number) => {
  let i = start
  while (i < code.length && (code[i] === ' ' || code[i] === '\t')) i++
  return code[i] ?? ''
}

function scanQuoted(
  code: string,
  start: number,
  quote: string,
  escapeMode: 'backslash' | 'double' | 'none',
  multiline: boolean,
): number {
  let i = start + quote.length
  while (i < code.length) {
    if (escapeMode === 'backslash' && code[i] === '\\') {
      i = Math.min(code.length, i + 2)
      continue
    }
    if (code.startsWith(quote, i)) {
      if (escapeMode === 'double' && code.startsWith(quote, i + quote.length)) {
        i += quote.length * 2
        continue
      }
      return i + quote.length
    }
    if (!multiline && code[i] === '\n') return i
    i++
  }
  return i
}

function scanDigits(code: string, start: number, pred: (c: number) => boolean) {
  let i = start
  while (i < code.length && (pred(code.charCodeAt(i)) || code[i] === '_')) i++
  return i
}

function scanNumber(code: string, start: number): number {
  let i = start
  const prefix = code[i + 1]
  if (code[i] === '0' && prefix && 'xboXBO'.includes(prefix)) {
    return scanDigits(code, i + 2, isHex)
  }
  i = scanDigits(code, i, isDigit)
  if (code[i] === '.' && isDigit(code.charCodeAt(i + 1))) {
    i = scanDigits(code, i + 1, isDigit)
  }
  if (code[i] === 'e' || code[i] === 'E') {
    const exp = i + (code[i + 1] === '+' || code[i + 1] === '-' ? 2 : 1)
    if (isDigit(code.charCodeAt(exp))) i = scanDigits(code, exp, isDigit)
  }
  while (i < code.length && isIdentPart(code.charCodeAt(i))) i++
  return i
}

type StructuredSpec = {
  keywords: ReadonlySet<string>
  types: ReadonlySet<string>
  lineComment?: string
  blockComment?: boolean
  backtick?: 'js' | 'go'
  rustQuote?: boolean
  pyString?: boolean
  sqlQuote?: boolean
  jsonKeys?: boolean
  signedNum?: boolean
  caseInsensitive?: boolean
  pascalType?: boolean
  ops: string
}

const SPECS = {
  js: {
    keywords: KW.js,
    types: TYPES.js,
    lineComment: '//',
    blockComment: true,
    backtick: 'js',
    pascalType: true,
    ops: OP_CHARS,
  },
  go: {
    keywords: KW.go,
    types: TYPES.go,
    lineComment: '//',
    blockComment: true,
    backtick: 'go',
    pascalType: true,
    ops: OP_CHARS,
  },
  rust: {
    keywords: KW.rust,
    types: TYPES.rust,
    lineComment: '//',
    blockComment: true,
    rustQuote: true,
    pascalType: true,
    ops: OP_CHARS,
  },
  py: {
    keywords: KW.py,
    types: TYPES.py,
    lineComment: '#',
    pyString: true,
    pascalType: true,
    ops: OP_CHARS,
  },
  sql: {
    keywords: KW.sql,
    types: TYPES.sql,
    lineComment: '--',
    blockComment: true,
    sqlQuote: true,
    caseInsensitive: true,
    ops: OP_CHARS,
  },
  json: {
    keywords: KW.json,
    types: TYPES.empty,
    jsonKeys: true,
    signedNum: true,
    ops: ':',
  },
  jsonc: {
    keywords: KW.json,
    types: TYPES.empty,
    lineComment: '//',
    blockComment: true,
    jsonKeys: true,
    signedNum: true,
    ops: ':',
  },
} satisfies Record<string, StructuredSpec>

function scanStructured(code: string, spec: StructuredSpec): SyntaxToken[] {
  const out = emitter()
  let i = 0
  while (i < code.length) {
    const ch = code[i]!
    const cc = code.charCodeAt(i)
    if (spec.lineComment && code.startsWith(spec.lineComment, i)) {
      const next = lineEnd(code, i + spec.lineComment.length)
      out.push('cm', code.slice(i, next), i)
      i = next
      continue
    }
    if (spec.blockComment && ch === '/' && code[i + 1] === '*') {
      const next = blockEnd(code, i + 2, '*/')
      out.push('cm', code.slice(i, next), i)
      i = next
      continue
    }
    const pyPref =
      spec.pyString &&
      'rfbuRFBU'.includes(ch) &&
      (code[i + 1] === '"' || code[i + 1] === "'")
    if (pyPref || ch === '"' || (ch === '`' && spec.backtick) || ch === "'") {
      if (ch === "'" && spec.rustQuote) {
        if (code[i + 1] === '\\') {
          const next = scanQuoted(code, i, "'", 'backslash', false)
          out.push('str', code.slice(i, next), i)
          i = next
          continue
        }
        if (code[i + 1] !== '\n' && code[i + 2] === "'") {
          out.push('str', code.slice(i, i + 3), i)
          i += 3
          continue
        }
        if (isIdentStart(code.charCodeAt(i + 1))) {
          let j = i + 2
          while (j < code.length && isIdentPart(code.charCodeAt(j))) j++
          out.push('type', code.slice(i, j), i)
          i = j
          continue
        }
      }
      if (ch === "'" && spec.jsonKeys) {
        out.push('plain', ch, i++)
        continue
      }
      const qPos = pyPref ? i + 1 : i
      const q = code[qPos]!
      const isTriple = spec.pyString && code.startsWith(q.repeat(3), qPos)
      const escapeMode =
        spec.sqlQuote && (q === "'" || q === '"')
          ? 'double'
          : q === '`' && spec.backtick === 'go'
            ? 'none'
            : 'backslash'
      const next = scanQuoted(
        code,
        qPos,
        isTriple ? q.repeat(3) : q,
        escapeMode,
        isTriple || q === '`' || Boolean(spec.sqlQuote),
      )
      const kind: SyntaxTokenKind =
        spec.sqlQuote && q === '"'
          ? 'type'
          : spec.jsonKeys && nextNonSpace(code, next) === ':'
            ? 'type'
            : 'str'
      out.push(kind, code.slice(i, next), i)
      i = next
      continue
    }
    if (spec.pyString && ch === '@' && isIdentStart(code.charCodeAt(i + 1))) {
      let j = i + 2
      while (
        j < code.length &&
        (isIdentPart(code.charCodeAt(j)) || code[j] === '.')
      )
        j++
      out.push('type', code.slice(i, j), i)
      i = j
      continue
    }
    if (
      isDigit(cc) ||
      (ch === '.' && isDigit(code.charCodeAt(i + 1))) ||
      (spec.signedNum && ch === '-' && isDigit(code.charCodeAt(i + 1)))
    ) {
      const next = scanNumber(code, ch === '-' ? i + 1 : i)
      out.push('num', code.slice(i, next), i)
      i = next
      continue
    }
    if (isIdentStart(cc)) {
      let j = i + 1
      while (j < code.length && isIdentPart(code.charCodeAt(j))) j++
      const word = code.slice(i, j)
      const lookup = spec.caseInsensitive ? word.toLowerCase() : word
      let kind: SyntaxTokenKind = 'plain'
      if (spec.keywords.has(lookup)) kind = 'kw'
      else if (
        spec.types.has(lookup) ||
        (spec.pascalType && isUpper(cc) && word.length > 1)
      )
        kind = 'type'
      else if (!spec.jsonKeys && nextNonSpace(code, j) === '(') kind = 'fn'
      out.push(kind, word, i)
      i = j
      continue
    }
    out.push(spec.ops.includes(ch) ? 'op' : 'plain', ch, i++)
  }
  return out.tokens
}

function scanShell(code: string): SyntaxToken[] {
  const out = emitter()
  let i = 0
  while (i < code.length) {
    const ch = code[i]!
    const prev = i > 0 ? code[i - 1]! : '\n'
    const atBoundary = isSpace(prev.charCodeAt(0)) || ';|&('.includes(prev)
    if (ch === '#' && atBoundary) {
      const next = lineEnd(code, i + 1)
      out.push('cm', code.slice(i, next), i)
      i = next
    } else if (ch === '\\' && i + 1 < code.length) {
      out.push('op', code.slice(i, i + 2), i)
      i += 2
    } else if (ch === "'" || ch === '"') {
      const next = scanQuoted(
        code,
        i,
        ch,
        ch === '"' ? 'backslash' : 'none',
        true,
      )
      out.push('str', code.slice(i, next), i)
      i = next
    } else if (ch === '$') {
      const nextCh = code[i + 1]
      const next =
        nextCh === '{'
          ? blockEnd(code, i + 2, '}')
          : nextCh && '?$!#@*0123456789'.includes(nextCh)
            ? i + 2
            : scanDigits(code, i + 1, isIdentPart)
      out.push(next > i + 1 ? 'type' : 'plain', code.slice(i, next), i)
      i = next
    } else if (
      ch === '-' &&
      atBoundary &&
      i + 1 < code.length &&
      !isSpace(code.charCodeAt(i + 1))
    ) {
      let j = i + 1
      while (
        j < code.length &&
        !isSpace(code.charCodeAt(j)) &&
        !'=;|&)'.includes(code[j]!)
      )
        j++
      out.push('op', code.slice(i, j), i)
      i = j
    } else if (isDigit(code.charCodeAt(i)) && atBoundary) {
      const next = scanNumber(code, i)
      out.push('num', code.slice(i, next), i)
      i = next
    } else if (isIdentStart(code.charCodeAt(i))) {
      const next = scanDigits(code, i + 1, isIdentPart)
      out.push(
        atBoundary && KW.sh.has(code.slice(i, next)) ? 'kw' : 'plain',
        code.slice(i, next),
        i,
      )
      i = next
    } else {
      out.push('|&;<>!='.includes(ch) ? 'op' : 'plain', ch, i++)
    }
  }
  return out.tokens
}

function scanYaml(code: string): SyntaxToken[] {
  const out = emitter()
  let offset = 0
  for (const line of code.split(/(?<=\n)/)) {
    let i = 0
    while (i < line.length && (line[i] === ' ' || line[i] === '\t')) i++
    out.push('plain', line.slice(0, i), offset)
    const rest = line.slice(i)
    if (rest.startsWith('#')) {
      out.push('cm', rest, offset + i)
      offset += line.length
      continue
    }
    if (rest.startsWith('---') || rest.startsWith('...')) {
      out.push('op', rest.slice(0, 3), offset + i)
      out.push('plain', rest.slice(3), offset + i + 3)
      offset += line.length
      continue
    }
    if (rest.startsWith('- ')) {
      out.push('op', '-', offset + i)
      out.push('plain', ' ', offset + i + 1)
      i += 2
    }
    const colon = line.indexOf(':', i)
    if (
      colon > i &&
      (colon + 1 === line.length || isSpace(line.charCodeAt(colon + 1))) &&
      line[i] !== '"' &&
      line[i] !== "'"
    ) {
      out.push('type', line.slice(i, colon), offset + i)
      out.push('op', ':', offset + colon)
      i = colon + 1
    }
    let j = i
    while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j++
    out.push('plain', line.slice(i, j), offset + i)
    const valStart = j
    while (j < line.length) {
      const ch = line[j]!
      if (
        ch === '#' &&
        (j === valStart || line[j - 1] === ' ' || line[j - 1] === '\t')
      ) {
        out.push('cm', line.slice(j), offset + j)
        break
      }
      if (ch === '"' || ch === "'") {
        const next = scanQuoted(
          line,
          j,
          ch,
          ch === '"' ? 'backslash' : 'none',
          false,
        )
        out.push('str', line.slice(j, next), offset + j)
        j = next
      } else if (j === valStart && ch !== '\n' && ch !== '\r') {
        let end = j
        while (
          end < line.length &&
          line[end] !== '\n' &&
          line[end] !== '\r' &&
          !(line[end] === '#' && (end === j || line[end - 1] === ' '))
        )
          end++
        const chunk = line.slice(j, end)
        const trimmed = chunk.trimEnd()
        const kind: SyntaxTokenKind = KW.yaml.has(trimmed.toLowerCase())
          ? 'kw'
          : /^-?\d+(?:\.\d+)?$/.test(trimmed)
            ? 'num'
            : 'str'
        out.push(trimmed ? kind : 'plain', trimmed, offset + j)
        out.push(
          'plain',
          chunk.slice(trimmed.length),
          offset + j + trimmed.length,
        )
        j = end
      } else {
        out.push('plain', ch, offset + j++)
      }
    }
    offset += line.length
  }
  return out.tokens
}

function scanCss(code: string, scss: boolean): SyntaxToken[] {
  const out = emitter()
  const isCssWord = (c: number) => isIdentPart(c) || c === 45
  let i = 0
  while (i < code.length) {
    const ch = code[i]!
    const cc = code.charCodeAt(i)
    if (ch === '/' && code[i + 1] === '*') {
      const next = blockEnd(code, i + 2, '*/')
      out.push('cm', code.slice(i, next), i)
      i = next
    } else if (scss && ch === '/' && code[i + 1] === '/') {
      const next = lineEnd(code, i + 2)
      out.push('cm', code.slice(i, next), i)
      i = next
    } else if (ch === '"' || ch === "'") {
      const next = scanQuoted(code, i, ch, 'backslash', false)
      out.push('str', code.slice(i, next), i)
      i = next
    } else if (ch === '@' || ch === '!') {
      const next = scanDigits(code, i + 1, isCssWord)
      out.push(next > i + 1 ? 'kw' : 'op', code.slice(i, next), i)
      i = next
    } else if (ch === '#' && isHex(code.charCodeAt(i + 1))) {
      const next = scanDigits(code, i + 1, isHex)
      out.push('num', code.slice(i, next), i)
      i = next
    } else if (isDigit(cc)) {
      let next = scanNumber(code, i)
      if (code[next] === '%') next++
      out.push('num', code.slice(i, next), i)
      i = next
    } else if ((ch === '-' && code[i + 1] === '-') || (scss && ch === '$')) {
      const head = ch === '-' ? i + 2 : i + 1
      const next = scanDigits(code, head, isCssWord)
      out.push(next > head ? 'type' : 'plain', code.slice(i, next), i)
      i = next
    } else if (isIdentStart(cc)) {
      const next = scanDigits(code, i + 1, isCssWord)
      const after = nextNonSpace(code, next)
      out.push(
        after === '(' ? 'fn' : after === ':' ? 'type' : 'plain',
        code.slice(i, next),
        i,
      )
      i = next
    } else {
      out.push(':>+~*='.includes(ch) ? 'op' : 'plain', ch, i++)
    }
  }
  return out.tokens
}

function scanHtml(code: string): SyntaxToken[] {
  const out = emitter()
  let i = 0
  while (i < code.length) {
    if (code.startsWith('<!--', i)) {
      const next = blockEnd(code, i + 4, '-->')
      out.push('cm', code.slice(i, next), i)
      i = next
    } else if (code[i] === '<') {
      let j = i + 1
      if (code[j] === '!' || code[j] === '?') {
        const next = blockEnd(code, j + 1, '>')
        out.push('kw', code.slice(i, next), i)
        i = next
        continue
      }
      if (code[j] === '/') j++
      out.push('op', code.slice(i, j), i)
      i = j
      while (
        i < code.length &&
        !isSpace(code.charCodeAt(i)) &&
        code[i] !== '>' &&
        code[i] !== '/'
      )
        i++
      out.push('kw', code.slice(j, i), j)
      while (i < code.length) {
        const ch = code[i]!
        if (ch === '>') {
          out.push('op', '>', i++)
          break
        }
        if (ch === '/' && code[i + 1] === '>') {
          out.push('op', '/>', i)
          i += 2
          break
        }
        if (ch === '"' || ch === "'") {
          const next = scanQuoted(code, i, ch, 'none', true)
          out.push('str', code.slice(i, next), i)
          i = next
        } else if (ch === '=' || isSpace(code.charCodeAt(i))) {
          out.push(ch === '=' ? 'op' : 'plain', ch, i++)
        } else {
          let k = i
          while (
            k < code.length &&
            !isSpace(code.charCodeAt(k)) &&
            !'=>'.includes(code[k]!) &&
            !(code[k] === '/' && code[k + 1] === '>')
          )
            k++
          out.push('type', code.slice(i, k), i)
          i = k
        }
      }
    } else {
      const next = code.indexOf('<', i)
      const end = next === -1 ? code.length : next
      out.push('plain', code.slice(i, end), i)
      i = end
    }
  }
  return out.tokens
}

function scanLines(code: string, mode: 'md' | 'diff'): SyntaxToken[] {
  const out = emitter()
  let offset = 0
  for (const line of code.split(/(?<=\n)/)) {
    if (mode === 'diff') {
      let kind: SyntaxTokenKind = 'plain'
      if (
        line.startsWith('+++') ||
        line.startsWith('---') ||
        line.startsWith('diff ') ||
        line.startsWith('index ')
      )
        kind = 'cm'
      else if (line.startsWith('@@')) kind = 'type'
      else if (line.startsWith('+')) kind = 'kw'
      else if (line.startsWith('-')) kind = 'str'
      out.push(kind, line, offset)
    } else if (line.startsWith('#')) {
      out.push('kw', line, offset)
    } else if (
      line.startsWith('```') ||
      line.startsWith('~~~') ||
      line.startsWith('>')
    ) {
      out.push('cm', line, offset)
    } else {
      let i = 0
      while (i < line.length) {
        if (line[i] === '`') {
          const end = line.indexOf('`', i + 1)
          const next = end === -1 ? i + 1 : end + 1
          out.push(
            end === -1 ? 'plain' : 'str',
            line.slice(i, next),
            offset + i,
          )
          i = next
        } else if (line.startsWith('**', i)) {
          const end = line.indexOf('**', i + 2)
          if (end !== -1) {
            out.push('kw', line.slice(i, end + 2), offset + i)
            i = end + 2
          } else {
            out.push('plain', line[i]!, offset + i++)
          }
        } else {
          out.push('plain', line[i]!, offset + i++)
        }
      }
    }
    offset += line.length
  }
  return out.tokens
}

/** Normalizes a Markdown fence info string or `language-*` class name into a display tag. */
export function normalizeCodeLanguage(raw?: string): string {
  if (!raw) return 'text'
  const token = raw
    .trim()
    .split(/\s+/)[0]
    ?.replace(/^language-/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9_+#.-]/g, '')
  return token || 'text'
}

/**
 * Synchronously tokenizes a fenced code block into lossless Paper & Ink spans in linear time.
 * Unknown languages and oversized blocks return a single plain token with zero regex backtracking.
 */
export function tokenizeCode(code: string, language?: string): SyntaxToken[] {
  if (!code) return []
  if (code.length > MAX_HIGHLIGHT_CHARS) {
    return [{ kind: 'plain', text: code, offset: 0 }]
  }
  switch (normalizeCodeLanguage(language)) {
    case 'ts':
    case 'tsx':
    case 'mts':
    case 'cts':
    case 'typescript':
    case 'js':
    case 'jsx':
    case 'vela-ui':
    case 'mjs':
    case 'cjs':
    case 'javascript':
      return scanStructured(code, SPECS.js)
    case 'go':
    case 'golang':
      return scanStructured(code, SPECS.go)
    case 'rust':
    case 'rs':
      return scanStructured(code, SPECS.rust)
    case 'py':
    case 'python':
      return scanStructured(code, SPECS.py)
    case 'sql':
      return scanStructured(code, SPECS.sql)
    case 'json':
      return scanStructured(code, SPECS.json)
    case 'jsonc':
      return scanStructured(code, SPECS.jsonc)
    case 'bash':
    case 'sh':
    case 'zsh':
    case 'shell':
      return scanShell(code)
    case 'yaml':
    case 'yml':
      return scanYaml(code)
    case 'css':
      return scanCss(code, false)
    case 'scss':
      return scanCss(code, true)
    case 'html':
    case 'htm':
    case 'xml':
    case 'svg':
      return scanHtml(code)
    case 'md':
    case 'markdown':
      return scanLines(code, 'md')
    case 'diff':
    case 'patch':
      return scanLines(code, 'diff')
    default:
      return [{ kind: 'plain', text: code, offset: 0 }]
  }
}
