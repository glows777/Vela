/**
 * Pure, cycle-free helpers for extracting explicit resumable session references
 * from Herdr terminals (`vela.session`, `pi.session_file`, `alma.session`,
 * Codex OSC 7577 keep-resume payloads, and CLI resume/session argv flags).
 */

import { normalizeHerdrEngine, unwrapHerdrShellArgv } from './herdr.ts'

export type ResumableEngineId = 'claude' | 'codex' | 'agy' | 'pi' | 'vela'

export type StaticSessionRef = {
  engine: ResumableEngineId
  sessionId?: string
  path?: string
}

type SessionTerminalLike = {
  engine?: string | null
  argv: readonly string[]
  labels: Readonly<Record<string, string>>
  foreground?: { name: string; argv: readonly string[] } | null
  status?: { app?: string; state?: string } | null
  records?: Readonly<Record<string, { msg?: string }>>
}

const RESUMABLE_ENGINES = new Set<string>([
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
])
const SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const VELA_SESSION_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
// biome-ignore lint/suspicious/noControlCharactersInRegex: match OSC 7577 resume frames
const OSC_7577_RE = /\x1b\]7577;([^\x07\x1b]*)(?:\x07|\x1b\\|$)/g
const OSC_7577_META_SUFFIX_RE = /(?::(?:pid|time|mac)=[^:\s]*)+$/
const SHELL_C_FLAG_RE = /^-[a-zA-Z]*c[a-zA-Z]*$/
const WRAPPER_SHELLS = new Set([
  'sh',
  'zsh',
  'bash',
  'dash',
  'ksh',
  'ash',
  'fish',
])

function isResumableEngine(
  raw: string | null | undefined,
): raw is ResumableEngineId {
  const norm = normalizeHerdrEngine(raw)
  return Boolean(norm && RESUMABLE_ENGINES.has(norm))
}

function isValidRefId(engine: ResumableEngineId, value: string): boolean {
  if (!value || value.startsWith('-')) return false
  if (engine === 'vela') return VELA_SESSION_ID_RE.test(value)
  return (
    SESSION_ID_RE.test(value) &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('..')
  )
}

export function extractArgvFlagValue(
  argv: readonly string[],
  flags: readonly string[],
): string | null {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    for (const flag of flags) {
      if (arg === flag) {
        const next = argv[i + 1]
        return next && !next.startsWith('-') ? next : null
      }
      if (flag.startsWith('--') && arg.startsWith(`${flag}=`)) {
        const value = arg.slice(flag.length + 1)
        return value && !value.startsWith('-') ? value : null
      }
    }
  }
  return null
}

function splitCommandTokens(command: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  let hasToken = false
  for (const ch of command.trim()) {
    if (escaped) {
      current += ch
      escaped = false
      hasToken = true
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      hasToken = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      hasToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current)
        current = ''
        hasToken = false
      }
      continue
    }
    current += ch
    hasToken = true
  }
  if (hasToken) tokens.push(current)
  return tokens
}

function unwrapResumeTokens(argv: readonly string[]): readonly string[] {
  let unwrapped = unwrapHerdrShellArgv(argv)
  if (
    unwrapped.length === 3 &&
    SHELL_C_FLAG_RE.test(unwrapped[1] ?? '') &&
    WRAPPER_SHELLS.has(normalizeHerdrEngine(unwrapped[0]) ?? '')
  ) {
    const inner = splitCommandTokens(unwrapped[2] ?? '')
    unwrapped = inner[0] === 'exec' ? inner.slice(1) : inner
  }
  return unwrapped
}

export function extractCodexResumeIdFromArgv(
  argv: readonly string[],
): string | null {
  const unwrapped = unwrapResumeTokens(argv)
  if (unwrapped.length < 2) return null
  if (normalizeHerdrEngine(unwrapped[0]) !== 'codex') return null
  const val = extractArgvFlagValue(unwrapped, ['--resume', '-r'])
  if (val && isValidRefId('codex', val)) return val
  for (let i = 1; i < unwrapped.length; i++) {
    const arg = unwrapped[i]!
    if (arg === '--') break
    if (arg === 'resume') {
      const next = unwrapped[i + 1]
      return next && !next.startsWith('-') && isValidRefId('codex', next)
        ? next
        : null
    }
  }
  return null
}

export function extractCodexOsc7577ResumeId(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  let payload = trimmed
  if (trimmed.includes('\x1b]7577;')) {
    let lastPayload: string | null = null
    OSC_7577_RE.lastIndex = 0
    for (
      let match = OSC_7577_RE.exec(trimmed);
      match;
      match = OSC_7577_RE.exec(trimmed)
    ) {
      lastPayload = match[1]?.trim() ?? ''
    }
    if (!lastPayload) return null
    payload = lastPayload
  }
  payload = payload.replace(OSC_7577_META_SUFFIX_RE, '').trim()
  if (!payload || payload === 'clear') return null
  if (payload.startsWith('cmd=')) payload = payload.slice(4).trim()
  return extractCodexResumeIdFromArgv(splitCommandTokens(payload))
}

export function parseHerdrSessionLabel(
  raw: string,
  fallback: string | null | undefined,
  fileOnly = false,
): StaticSessionRef | null {
  const value = raw.trim()
  if (!value) return null
  const typed = /^([a-zA-Z0-9_-]+):(id|file):(.+)$/.exec(value)
  if (typed) {
    if (!isResumableEngine(typed[1])) return null
    const engine = normalizeHerdrEngine(typed[1]) as ResumableEngineId
    const target = typed[3]!.trim()
    if (!target || (typed[2] === 'file' && engine === 'vela')) return null
    if (typed[2] === 'id') {
      return isValidRefId(engine, target) ? { engine, sessionId: target } : null
    }
    return { engine, path: target }
  }
  const colon = /^([a-zA-Z0-9_-]+):([^:/]+)$/.exec(value)
  if (colon && isResumableEngine(colon[1])) {
    const engine = normalizeHerdrEngine(colon[1]) as ResumableEngineId
    const target = colon[2]!.trim()
    return isValidRefId(engine, target) ? { engine, sessionId: target } : null
  }
  if (!isResumableEngine(fallback)) return null
  const engine = normalizeHerdrEngine(fallback) as ResumableEngineId
  if (fileOnly || (engine !== 'vela' && value.endsWith('.jsonl'))) {
    return engine === 'vela' ? null : { engine, path: value }
  }
  return isValidRefId(engine, value) ? { engine, sessionId: value } : null
}

function detectCandidateEngine(
  terminal: SessionTerminalLike,
): ResumableEngineId | null {
  const fg = terminal.foreground
  const fgArgv = fg?.argv.length ? unwrapHerdrShellArgv(fg.argv)[0] : null
  const termArgv = terminal.argv.length
    ? unwrapHerdrShellArgv(terminal.argv)[0]
    : null
  for (const raw of [
    fgArgv,
    fg?.name,
    terminal.status?.app,
    terminal.engine,
    termArgv,
  ]) {
    const norm = normalizeHerdrEngine(raw)
    if (norm && RESUMABLE_ENGINES.has(norm)) return norm as ResumableEngineId
  }
  return null
}

function extractIdFromPiPath(filePath: string): string | null {
  const norm = filePath.replaceAll('\\', '/')
  const base = norm.slice(norm.lastIndexOf('/') + 1)
  if (!base.endsWith('.jsonl')) return null
  const stem = base.slice(0, -6)
  const idx = stem.lastIndexOf('_')
  const id = idx >= 0 ? stem.slice(idx + 1) : stem
  return UUID_RE.test(id) ? id : null
}

function extractArgvSessionRef(
  argv: readonly string[],
  fallbackEngine?: ResumableEngineId | null,
): StaticSessionRef | null {
  const unwrapped = unwrapResumeTokens(argv)
  if (unwrapped.length < 2) return null
  const rawEngine = normalizeHerdrEngine(unwrapped[0])
  const engine =
    rawEngine && RESUMABLE_ENGINES.has(rawEngine)
      ? (rawEngine as ResumableEngineId)
      : fallbackEngine
  if (!engine) return null
  switch (engine) {
    case 'codex': {
      const id = extractCodexResumeIdFromArgv(unwrapped)
      return id ? { engine: 'codex', sessionId: id } : null
    }
    case 'claude': {
      const id = extractArgvFlagValue(unwrapped, [
        '--resume',
        '-r',
        '--session-id',
      ])
      return id && isValidRefId('claude', id)
        ? { engine: 'claude', sessionId: id }
        : null
    }
    case 'agy': {
      const id = extractArgvFlagValue(unwrapped, [
        '--conversation',
        '--resume',
        '-r',
      ])
      return id && isValidRefId('agy', id)
        ? { engine: 'agy', sessionId: id }
        : null
    }
    case 'pi': {
      const val = extractArgvFlagValue(unwrapped, ['--session', '--session-id'])
      if (!val) return null
      if (val.endsWith('.jsonl') || val.includes('/')) {
        const id = extractIdFromPiPath(val)
        return id
          ? { engine: 'pi', sessionId: id, path: val }
          : { engine: 'pi', path: val }
      }
      return isValidRefId('pi', val) ? { engine: 'pi', sessionId: val } : null
    }
    case 'vela': {
      const id = extractArgvFlagValue(unwrapped, ['--session'])
      return id && isValidRefId('vela', id)
        ? { engine: 'vela', sessionId: id }
        : null
    }
  }
}

/**
 * Synchronously extracts an explicit resumable session reference from a
 * terminal's labels, OSC 7577 keep-resume records, or unwrapped argv.
 */
export function extractStaticSessionRef(
  terminal: SessionTerminalLike,
): StaticSessionRef | null {
  const engine = detectCandidateEngine(terminal)
  const labelChecks: Array<[string | undefined, string | null, boolean]> = [
    [terminal.labels['vela.session'], engine, false],
    ...(engine === 'pi' || terminal.labels['pi.session_file']
      ? ([
          [terminal.labels['pi.session_file'], 'pi', true],
          [terminal.labels['alma.session'], 'pi', false],
        ] as Array<[string | undefined, string | null, boolean]>)
      : []),
  ]
  for (const [raw, fallback, fileOnly] of labelChecks) {
    if (!raw) continue
    const parsed = parseHerdrSessionLabel(raw, fallback, fileOnly)
    if (parsed) return parsed
  }

  for (const raw of [
    terminal.labels['herdr.resume'],
    terminal.labels['hc.resume'],
    terminal.labels['vela.keep_resume'],
    terminal.records?.['7577']?.msg,
  ]) {
    if (!raw) continue
    const id = extractCodexOsc7577ResumeId(raw)
    if (id) return { engine: 'codex', sessionId: id }
  }

  const fgRef = terminal.foreground?.argv.length
    ? extractArgvSessionRef(terminal.foreground.argv, engine)
    : null
  if (fgRef) return fgRef
  return extractArgvSessionRef(terminal.argv, engine)
}

/** True when a terminal carries an explicit resumable session reference for one of the 5 CLIs. */
export function hasResumableHerdrSession(
  terminal: SessionTerminalLike,
): boolean {
  const ref = extractStaticSessionRef(terminal)
  if (!ref) return false
  return Boolean(ref.sessionId || ref.path)
}
