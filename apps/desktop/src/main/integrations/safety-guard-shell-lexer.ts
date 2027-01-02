/**
 * Zero-dependency POSIX shell lexer and pipeline segmenter for safety-guard rules.
 *
 * Handles single/double quotes, backslash escapes, comments, `&&`/`||`/`;`/`|`
 * boundaries, redirections (`2>&1`, `&>/dev/null`, `>/dev/null`, `<<<`),
 * heredocs (`<<`, `<<-`, quoted and unquoted), `$(...)` and backtick command
 * substitutions, brace groups (`{ ...; }`), and common command wrappers
 * (`sudo`, `env`, `command`, `builtin`, `exec`, `nohup`, `nice`, `timeout`, `xargs`).
 */

const words = (spec: string) => new Set(spec.split(' '))
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const DIGITS_ONLY_RE = /^[0-9]+$/
const SHELL_KEYWORDS = words('if then do else elif while until ! { }')
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: words('-u -g -C -h -p -r -t -T -U'),
  env: words('-u -C -S --unset --chdir'),
  timeout: words('-s -k --signal --kill-after'),
  xargs: words(
    '-n -I -J -L -P -s -d -E -a --max-args --replace --max-lines --max-procs --max-chars --delimiter --eof --arg-file',
  ),
}

export type ShellToken = {
  raw: string
  value: string
  singleQuotedOnly: boolean
  substitutions: string[]
}
type ShellSegment = { tokens: ShellToken[] }
export type ParsedCommand = { cmd: string; args: ShellToken[] }
type PendingHeredoc = { delim: string; stripTabs: boolean; quoted: boolean }

function commandBasename(raw: string): string {
  const normalized = raw.replaceAll('\\', '/')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

function readDollarParen(
  input: string,
  startIdx: number,
): { body: string; endIdx: number } | null {
  let depth = 0
  let quote: '' | "'" | '"' = ''
  let i = startIdx + 2
  const bodyStart = i
  while (i < input.length) {
    const ch = input[i]!
    if (quote === "'") {
      if (ch === "'") quote = ''
      i++
      continue
    }
    if (ch === '\\' && i + 1 < input.length) {
      i += 2
      continue
    }
    if (quote === '"') {
      if (ch === '"') quote = ''
      else if (ch === '$' && input[i + 1] === '(') {
        const nested = readDollarParen(input, i)
        if (nested) {
          i = nested.endIdx + 1
          continue
        }
      }
      i++
      continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '(') depth++
    else if (ch === ')') {
      if (depth === 0) return { body: input.slice(bodyStart, i), endIdx: i }
      depth--
    }
    i++
  }
  return null
}

function readHeredocSpec(
  input: string,
  startIdx: number,
): { spec: PendingHeredoc | null; nextIdx: number } {
  let i = startIdx + 2
  let stripTabs = false
  if (input[i] === '-') {
    stripTabs = true
    i++
  }
  while (i < input.length && (input[i] === ' ' || input[i] === '\t')) i++
  let delim = ''
  let quoted = false
  let q: '' | "'" | '"' = ''
  while (i < input.length) {
    const ch = input[i]!
    if (q) {
      if (ch === q) {
        q = ''
        i++
        continue
      }
      if (q === '"' && ch === '\\' && i + 1 < input.length) {
        delim += input[i + 1]!
        i += 2
        continue
      }
      delim += ch
      i++
      continue
    }
    if (' \t\r\n;&|()<>'.includes(ch)) break
    if (ch === "'" || ch === '"') {
      quoted = true
      q = ch
      i++
      continue
    }
    if (ch === '\\' && i + 1 < input.length) {
      quoted = true
      delim += input[i + 1]!
      i += 2
      continue
    }
    delim += ch
    i++
  }
  return { spec: delim ? { delim, stripTabs, quoted } : null, nextIdx: i }
}

function consumePendingHeredocs(
  input: string,
  startIdx: number,
  queue: PendingHeredoc[],
  allSubstitutions: string[],
): number {
  let i = startIdx
  while (queue.length > 0 && i < input.length) {
    const hd = queue.shift()!
    const bodyStart = i
    let bodyEnd = input.length
    while (i < input.length) {
      const lineStart = i
      const nl = input.indexOf('\n', i)
      const lineEnd = nl >= 0 ? nl : input.length
      let line = input.slice(lineStart, lineEnd)
      if (line.endsWith('\r')) line = line.slice(0, -1)
      if (hd.stripTabs) line = line.replace(/^\t+/, '')
      i = nl >= 0 ? nl + 1 : input.length
      if (line === hd.delim) {
        bodyEnd = lineStart
        break
      }
    }
    if (!hd.quoted) {
      const body = input.slice(bodyStart, bodyEnd)
      for (let j = 0; j < body.length; ) {
        const ch = body[j]!
        if (ch === '\\' && j + 1 < body.length) {
          j += 2
          continue
        }
        if (ch === '$' && body[j + 1] === '(') {
          const nested = readDollarParen(body, j)
          if (nested) {
            allSubstitutions.push(nested.body)
            j = nested.endIdx + 1
            continue
          }
        }
        if (ch === '`') {
          const end = body.indexOf('`', j + 1)
          if (end > j) {
            allSubstitutions.push(body.slice(j + 1, end))
            j = end + 1
            continue
          }
        }
        j++
      }
    }
  }
  return i
}

export function parseShellPipelines(input: string): {
  pipelines: ShellSegment[][]
  substitutions: string[]
} {
  const pipelines: ShellSegment[][] = []
  const allSubstitutions: string[] = []
  const pendingHeredocs: PendingHeredoc[] = []
  let currentPipeline: ShellSegment[] = []
  let currentTokens: ShellToken[] = []
  let raw = ''
  let value = ''
  let hasToken = false
  let sawUnquotedOrDouble = false
  let tokenSubs: string[] = []
  let quote: '' | "'" | '"' = ''
  let skipNextRedirTarget = false

  const clearTokenBuf = () => {
    raw = ''
    value = ''
    hasToken = false
    sawUnquotedOrDouble = false
    tokenSubs = []
  }
  const flushToken = () => {
    if (!hasToken) return
    if (skipNextRedirTarget) {
      skipNextRedirTarget = false
      clearTokenBuf()
      return
    }
    currentTokens.push({
      raw,
      value,
      singleQuotedOnly: !sawUnquotedOrDouble,
      substitutions: tokenSubs,
    })
    clearTokenBuf()
  }
  const flushSegment = () => {
    flushToken()
    skipNextRedirTarget = false
    if (currentTokens.length > 0) {
      currentPipeline.push({ tokens: currentTokens })
      currentTokens = []
    }
  }
  const flushPipeline = () => {
    flushSegment()
    if (currentPipeline.length > 0) {
      pipelines.push(currentPipeline)
      currentPipeline = []
    }
  }

  const consumeSubstitution = (
    idx: number,
    inDoubleQuote: boolean,
  ): number | null => {
    const ch = input[idx]!
    if (ch === '$' && input[idx + 1] === '(') {
      const nested = readDollarParen(input, idx)
      if (!nested) return null
      if (!inDoubleQuote) {
        hasToken = true
        sawUnquotedOrDouble = true
      }
      const slice = input.slice(idx, nested.endIdx + 1)
      raw += slice
      value += slice
      tokenSubs.push(nested.body)
      allSubstitutions.push(nested.body)
      return nested.endIdx + 1
    }
    if (ch === '`') {
      const end = input.indexOf('`', idx + 1)
      if (end <= idx) return null
      if (!inDoubleQuote) {
        hasToken = true
        sawUnquotedOrDouble = true
      }
      const inner = input.slice(idx + 1, end)
      const slice = input.slice(idx, end + 1)
      raw += slice
      value += slice
      tokenSubs.push(inner)
      allSubstitutions.push(inner)
      return end + 1
    }
    return null
  }

  for (let i = 0; i < input.length; ) {
    const ch = input[i]!
    if (quote === "'") {
      if (ch === "'") quote = ''
      else value += ch
      raw += ch
      i++
      continue
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = ''
        raw += ch
        i++
        continue
      }
      if (ch === '\\' && i + 1 < input.length) {
        const next = input[i + 1]!
        raw += ch + next
        value +=
          next === '"' || next === '\\' || next === '$' || next === '`'
            ? next
            : ch + next
        i += 2
        continue
      }
      const nextAfterSub = consumeSubstitution(i, true)
      if (nextAfterSub !== null) {
        i = nextAfterSub
        continue
      }
      raw += ch
      value += ch
      i++
      continue
    }

    if (ch === '#' && !hasToken) {
      while (i < input.length && input[i] !== '\n') i++
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushToken()
      i++
      continue
    }
    if (ch === '\n') {
      flushPipeline()
      i = consumePendingHeredocs(
        input,
        i + 1,
        pendingHeredocs,
        allSubstitutions,
      )
      continue
    }
    if (ch === ';' || ch === '(' || ch === ')') {
      flushPipeline()
      i++
      continue
    }
    if (ch === '&') {
      if (input[i + 1] === '>') {
        flushToken()
        i += input[i + 2] === '>' ? 3 : 2
        skipNextRedirTarget = true
        continue
      }
      flushPipeline()
      i += input[i + 1] === '&' ? 2 : 1
      continue
    }
    if (ch === '|') {
      if (input[i + 1] === '|') {
        flushPipeline()
        i += 2
      } else {
        flushSegment()
        i += input[i + 1] === '&' ? 2 : 1
      }
      continue
    }
    if (ch === '<' && input[i + 1] === '<' && input[i + 2] !== '<') {
      if (hasToken && DIGITS_ONLY_RE.test(raw)) clearTokenBuf()
      else flushToken()
      const hd = readHeredocSpec(input, i)
      if (hd.spec) pendingHeredocs.push(hd.spec)
      i = hd.nextIdx
      continue
    }
    if (ch === '>' || ch === '<') {
      if (hasToken && DIGITS_ONLY_RE.test(raw)) clearTokenBuf()
      else flushToken()
      const nx = input[i + 1]
      if (ch === '<' && nx === '<' && input[i + 2] === '<') i += 3
      else if (
        (ch === '>' && (nx === '>' || nx === '&' || nx === '|')) ||
        (ch === '<' && (nx === '&' || nx === '>'))
      ) {
        i += 2
      } else {
        i += 1
      }
      skipNextRedirTarget = true
      continue
    }
    if (ch === "'") {
      hasToken = true
      quote = "'"
      raw += ch
      i++
      continue
    }
    if (ch === '"') {
      hasToken = true
      sawUnquotedOrDouble = true
      quote = '"'
      raw += ch
      i++
      continue
    }
    if (ch === '\\' && i + 1 < input.length) {
      hasToken = true
      sawUnquotedOrDouble = true
      const next = input[i + 1]!
      raw += ch + next
      if (next !== '\n') value += next
      i += 2
      continue
    }
    const nextAfterSub = consumeSubstitution(i, false)
    if (nextAfterSub !== null) {
      i = nextAfterSub
      continue
    }
    hasToken = true
    sawUnquotedOrDouble = true
    raw += ch
    value += ch
    i++
  }

  flushPipeline()
  return { pipelines, substitutions: allSubstitutions }
}

export function unwrapShellCommand(tokens: ShellToken[]): ParsedCommand | null {
  let idx = 0
  for (let guard = 0; guard < 16 && idx < tokens.length; guard++) {
    while (
      idx < tokens.length &&
      (SHELL_KEYWORDS.has(tokens[idx]!.value) ||
        ENV_ASSIGN_RE.test(tokens[idx]!.value))
    ) {
      idx++
    }
    if (idx >= tokens.length) return null
    const base = commandBasename(tokens[idx]!.value)

    if (
      base === 'builtin' ||
      base === 'exec' ||
      base === 'nohup' ||
      base === 'time'
    ) {
      idx++
      if (base === 'exec' && tokens[idx]?.value === '-a') idx += 2
      if (tokens[idx]?.value === '--') idx++
      continue
    }
    if (base === 'command') {
      idx++
      let isQuery = false
      while (idx < tokens.length && tokens[idx]!.value.startsWith('-')) {
        const flag = tokens[idx]!.value
        idx++
        if (flag === '--') break
        if (flag.includes('v') || flag.includes('V')) isQuery = true
      }
      if (isQuery) return { cmd: 'command', args: tokens.slice(idx) }
      continue
    }
    const valueFlags = WRAPPER_VALUE_FLAGS[base]
    if (valueFlags) {
      idx++
      while (idx < tokens.length) {
        const tok = tokens[idx]!.value
        if (tok === '--') {
          idx++
          break
        }
        if (valueFlags.has(tok)) {
          idx += 2
          continue
        }
        if (
          tok.startsWith('-') ||
          (base === 'env' && ENV_ASSIGN_RE.test(tok))
        ) {
          idx++
          continue
        }
        break
      }
      if (base === 'timeout' && idx < tokens.length) idx++
      continue
    }
    if (base === 'nice') {
      idx++
      if (tokens[idx]?.value === '-n') idx += 2
      else if (tokens[idx]?.value.startsWith('-')) idx++
      continue
    }
    return { cmd: base, args: tokens.slice(idx + 1) }
  }
  return null
}
