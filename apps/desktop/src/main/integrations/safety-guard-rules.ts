/**
 * Pure, Electron-free, zero-dependency pre-execution safety guard rule evaluator.
 *
 * Enforces strictly two universal, high-signal, zero-false-positive rules:
 * 1. `host-process-protection`: blocks commands that signal `$PPID` / `${PPID}` or
 *    terminate `herdr-core` holder processes (including via `pkill`, `killall`,
 *    `ps ... ppid ... | xargs kill`, or `$(...)` command substitutions).
 * 2. `blanket-git-and-secrets`: blocks blanket git staging (`git add -A`,
 *    `git add --all`, `git add .`, `git commit -a`, `git commit -am`, respecting
 *    global `-C <dir>` flags before the subcommand) and staging real `.env*`
 *    secret files while allowing safe template files (`.env.example`,
 *    `.env.sample`, `.env.template`, `.env.schema`).
 */

type SafetyGuardRuleId = 'host-process-protection' | 'blanket-git-and-secrets'

export type SafetyGuardDecision =
  | { readonly action: 'allow' }
  | {
      readonly action: 'block'
      readonly ruleId: SafetyGuardRuleId
      readonly reason: string
    }

export const SAFETY_GUARD_SAFE_ENV_TEMPLATES: readonly string[] = [
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.schema',
]

const SAFE_ENV_TEMPLATE_SET = new Set(SAFETY_GUARD_SAFE_ENV_TEMPLATES)
const MAX_NESTED_SHELL_DEPTH = 4
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_BINARIES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash'])
const PPID_REF_RE = /(?:^|[^\\])\$(?:\{PPID\}|PPID(?![A-Za-z0-9_]))/
const HERDR_CORE_PATTERN_RE = /\bherdr[-_.*[\]()?+]*core\b/i
const HERDR_EXACT_RE = /^herdr$/i
const PS_PPID_FIELD_RE = /(?:^|[,\s=])ppid(?:=|[,\s]|$)/i
const PROC_STAT_RE = /\/proc\/(?:\$\$|self)\/stat\b/
const DOT_ENV_RE = /^\.env(?:[.*].*)?$/i

const words = (spec: string) => new Set(spec.split(' '))

const GIT_GLOBAL_VALUE_FLAGS = words(
  '-C -c --git-dir --work-tree --namespace --super-prefix --config-env --exec-path',
)
const GIT_ADD_VALUE_FLAGS = words('--chmod --pathspec-from-file')
const GIT_COMMIT_VALUE_FLAGS = words(
  '-m -F -C -c -t --message --file --reuse-message --reedit-message --fixup --squash --template --cleanup --author --date --pathspec-from-file --trailer',
)
const GIT_COMMIT_SHORT_VALUE_CHARS = words('m F C c t')
const WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: words('-u -g -C -h -p -r -t -T -U'),
  env: words('-u -C -S --unset --chdir'),
  timeout: words('-s -k --signal --kill-after'),
  xargs: words(
    '-n -I -J -L -P -s -d -E -a --max-args --replace --max-lines --max-procs --max-chars --delimiter --eof --arg-file',
  ),
}
const PKILL_VALUE_FLAGS = words('-u -U -G -P -g -s -t -F --signal')
const SHELL_KEYWORDS = words('if then do else elif while !')
const PID_LOOKUP_CMDS = words('pgrep pidof ps grep egrep rg awk gawk mawk')

type ShellToken = {
  raw: string
  value: string
  singleQuotedOnly: boolean
  substitutions: string[]
}

type ShellSegment = { tokens: ShellToken[] }
type ParsedCommand = { cmd: string; args: ShellToken[] }

function block(ruleId: SafetyGuardRuleId, reason: string): SafetyGuardDecision {
  return { action: 'block', ruleId, reason }
}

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
    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === '(') {
      depth++
    } else if (ch === ')') {
      if (depth === 0) return { body: input.slice(bodyStart, i), endIdx: i }
      depth--
    }
    i++
  }
  return null
}

type PendingHeredoc = {
  delim: string
  stripTabs: boolean
  quoted: boolean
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
  return {
    spec: delim ? { delim, stripTabs, quoted } : null,
    nextIdx: i,
  }
}

function collectBodySubstitutions(body: string, out: string[]): void {
  for (let j = 0; j < body.length; ) {
    const ch = body[j]!
    if (ch === '\\' && j + 1 < body.length) {
      j += 2
      continue
    }
    if (ch === '$' && body[j + 1] === '(') {
      const nested = readDollarParen(body, j)
      if (nested) {
        out.push(nested.body)
        j = nested.endIdx + 1
        continue
      }
    }
    if (ch === '`') {
      const end = body.indexOf('`', j + 1)
      if (end > j) {
        out.push(body.slice(j + 1, end))
        j = end + 1
        continue
      }
    }
    j++
  }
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
      collectBodySubstitutions(
        input.slice(bodyStart, bodyEnd),
        allSubstitutions,
      )
    }
  }
  return i
}

function parsePipelines(input: string): {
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

  const flushToken = () => {
    if (!hasToken) return
    currentTokens.push({
      raw,
      value,
      singleQuotedOnly: !sawUnquotedOrDouble,
      substitutions: tokenSubs,
    })
    raw = ''
    value = ''
    hasToken = false
    sawUnquotedOrDouble = false
    tokenSubs = []
  }
  const flushSegment = () => {
    flushToken()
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
    if (ch === '<' && input[i + 1] === '<' && input[i + 2] !== '<') {
      flushToken()
      const hd = readHeredocSpec(input, i)
      if (hd.spec) pendingHeredocs.push(hd.spec)
      i = hd.nextIdx
      continue
    }
    if (ch === '&') {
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

function unwrapCommand(tokens: ShellToken[]): ParsedCommand | null {
  let idx = 0
  while (idx < tokens.length && SHELL_KEYWORDS.has(tokens[idx]!.value)) idx++

  for (let guard = 0; guard < 12 && idx < tokens.length; guard++) {
    while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx]!.value)) idx++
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

function segmentReferencesPpidExtraction(parsed: ParsedCommand): boolean {
  const joined = parsed.args.map((t) => t.value).join(' ')
  return (
    (parsed.cmd === 'ps' && PS_PPID_FIELD_RE.test(joined)) ||
    PROC_STAT_RE.test(joined)
  )
}

function segmentTargetsHerdrCorePid(parsed: ParsedCommand): boolean {
  return (
    PID_LOOKUP_CMDS.has(parsed.cmd) &&
    HERDR_CORE_PATTERN_RE.test(parsed.args.map((t) => t.value).join(' '))
  )
}

function checkHostProcessProtection(
  parsed: ParsedCommand,
  priorPipelineSegments: ParsedCommand[],
): SafetyGuardDecision | null {
  if (parsed.cmd === 'kill') {
    for (const arg of parsed.args) {
      if (!arg.singleQuotedOnly && PPID_REF_RE.test(arg.raw)) {
        return block(
          'host-process-protection',
          'Refusing to signal parent process ($PPID), which can terminate the host agent or terminal session.',
        )
      }
      for (const sub of arg.substitutions) {
        const subParsed = parsePipelines(sub).pipelines.flatMap((p) =>
          p
            .map((seg) => unwrapCommand(seg.tokens))
            .filter((x): x is ParsedCommand => x !== null),
        )
        if (subParsed.some(segmentReferencesPpidExtraction)) {
          return block(
            'host-process-protection',
            'Refusing to kill parent PID extracted via process inspection.',
          )
        }
        if (subParsed.some(segmentTargetsHerdrCorePid)) {
          return block(
            'host-process-protection',
            'Refusing to terminate herdr-core holder processes.',
          )
        }
      }
    }
    if (priorPipelineSegments.some(segmentReferencesPpidExtraction)) {
      return block(
        'host-process-protection',
        'Refusing to pipe parent PID (ppid) lookup into kill.',
      )
    }
    if (priorPipelineSegments.some(segmentTargetsHerdrCorePid)) {
      return block(
        'host-process-protection',
        'Refusing to pipe herdr-core process lookup into kill.',
      )
    }
  }

  if (parsed.cmd === 'pkill' || parsed.cmd === 'killall') {
    let afterDoubleDash = false
    for (let i = 0; i < parsed.args.length; i++) {
      const val = parsed.args[i]!.value
      if (!afterDoubleDash && val === '--') {
        afterDoubleDash = true
        continue
      }
      if (!afterDoubleDash && val.startsWith('-')) {
        if (PKILL_VALUE_FLAGS.has(val)) i++
        continue
      }
      if (HERDR_CORE_PATTERN_RE.test(val) || HERDR_EXACT_RE.test(val)) {
        return block(
          'host-process-protection',
          `Refusing to run ${parsed.cmd} targeting herdr-core holder processes.`,
        )
      }
    }
  }
  return null
}

function isBlanketGitAddPathspec(rawPath: string): boolean {
  const trimmed = rawPath.trim()
  return (
    trimmed === '.' ||
    trimmed === './' ||
    trimmed === ':/' ||
    trimmed === '*' ||
    trimmed === './*'
  )
}

function isBlockedDotEnvPathspec(rawPath: string): string | null {
  const normalized = rawPath.trim().replaceAll('\\', '/').replace(/\/+$/, '')
  if (!normalized) return null
  const slashIdx = normalized.lastIndexOf('/')
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized
  if (!DOT_ENV_RE.test(base)) return null
  return SAFE_ENV_TEMPLATE_SET.has(base.toLowerCase()) ? null : base
}

function checkBlanketGitAndSecrets(
  parsed: ParsedCommand,
): SafetyGuardDecision | null {
  if (parsed.cmd !== 'git') return null
  const args = parsed.args
  let i = 0
  while (i < args.length) {
    const val = args[i]!.value
    if (val === '--') {
      i++
      break
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(val)) {
      i += 2
      continue
    }
    if (val.startsWith('-')) {
      i++
      continue
    }
    break
  }
  if (i >= args.length) return null
  const subcommand = args[i]!.value
  const subArgs = args.slice(i + 1)

  if (subcommand === 'add' || subcommand === 'stage') {
    let afterDoubleDash = false
    for (let j = 0; j < subArgs.length; j++) {
      const val = subArgs[j]!.value
      if (!afterDoubleDash && val === '--') {
        afterDoubleDash = true
        continue
      }
      if (!afterDoubleDash && val.startsWith('-')) {
        if (
          val === '--all' ||
          val === '--no-ignore-removal' ||
          (!val.startsWith('--') && val.slice(1).includes('A'))
        ) {
          return block(
            'blanket-git-and-secrets',
            `Blanket git staging ("git ${subcommand} ${val}") is blocked; stage specific file paths instead.`,
          )
        }
        if (GIT_ADD_VALUE_FLAGS.has(val)) j++
        continue
      }
      if (isBlanketGitAddPathspec(val)) {
        return block(
          'blanket-git-and-secrets',
          `Blanket git staging ("git ${subcommand} ${val}") is blocked; stage specific file paths instead.`,
        )
      }
      const blockedEnv = isBlockedDotEnvPathspec(val)
      if (blockedEnv) {
        return block(
          'blanket-git-and-secrets',
          `Staging secret file "${blockedEnv}" via git ${subcommand} is blocked (only template files like .env.example/.env.sample/.env.template/.env.schema are allowed).`,
        )
      }
    }
    return null
  }

  if (subcommand === 'commit') {
    let afterDoubleDash = false
    for (let j = 0; j < subArgs.length; j++) {
      const val = subArgs[j]!.value
      if (!afterDoubleDash && val === '--') {
        afterDoubleDash = true
        continue
      }
      if (afterDoubleDash || !val.startsWith('-')) continue
      if (val === '--all') {
        return block(
          'blanket-git-and-secrets',
          'Blanket staging commit ("git commit --all") is blocked; stage specific files first.',
        )
      }
      if (GIT_COMMIT_VALUE_FLAGS.has(val)) {
        j++
        continue
      }
      if (!val.startsWith('--')) {
        const flags = val.slice(1)
        for (let k = 0; k < flags.length; k++) {
          const f = flags[k]!
          if (f === 'a') {
            return block(
              'blanket-git-and-secrets',
              `Blanket staging commit ("git commit ${val}") is blocked; stage specific files first.`,
            )
          }
          if (GIT_COMMIT_SHORT_VALUE_CHARS.has(f)) {
            if (k === flags.length - 1) j++
            break
          }
        }
      }
    }
  }
  return null
}

function extractInlineShellScript(parsed: ParsedCommand): string | null {
  if (!SHELL_BINARIES.has(parsed.cmd)) return null
  for (let i = 0; i < parsed.args.length; i++) {
    const val = parsed.args[i]!.value
    if (val === '--' || !val.startsWith('-')) return null
    if (val === '-c' || (!val.startsWith('--') && val.slice(1).includes('c'))) {
      return parsed.args[i + 1]?.value ?? null
    }
  }
  return null
}

function evaluateCommandAtDepth(
  command: string,
  depth: number,
): SafetyGuardDecision {
  if (!command?.trim() || depth > MAX_NESTED_SHELL_DEPTH) {
    return { action: 'allow' }
  }
  const { pipelines, substitutions } = parsePipelines(command)

  for (const pipeline of pipelines) {
    const priorParsed: ParsedCommand[] = []
    for (const seg of pipeline) {
      const parsed = unwrapCommand(seg.tokens)
      if (!parsed) continue
      const hostDecision = checkHostProcessProtection(parsed, priorParsed)
      if (hostDecision) return hostDecision
      const gitDecision = checkBlanketGitAndSecrets(parsed)
      if (gitDecision) return gitDecision
      const nestedShell = extractInlineShellScript(parsed)
      if (nestedShell) {
        const nestedDecision = evaluateCommandAtDepth(nestedShell, depth + 1)
        if (nestedDecision.action === 'block') return nestedDecision
      }
      priorParsed.push(parsed)
    }
  }

  for (const sub of substitutions) {
    const subDecision = evaluateCommandAtDepth(sub, depth + 1)
    if (subDecision.action === 'block') return subDecision
  }
  return { action: 'allow' }
}

/**
 * Deterministically evaluates a shell command string against Vela's two
 * universal pre-execution safety guard rules.
 */
export function evaluateSafetyGuardCommand(
  command: string,
): SafetyGuardDecision {
  return evaluateCommandAtDepth(command, 0)
}
