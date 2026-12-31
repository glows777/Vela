/**
 * Pure terminal classification, display title, engine/runtime tag, pin, tone,
 * status-mark, and activity timestamp projection shared by Host and Renderer.
 */

import {
  HERDR_GUI_LAUNCH_LABEL,
  HERDR_PINNED_LABEL,
  HERDR_SEEN_LABEL,
  HERDR_SLEEPING_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrActiveSubagentsState,
  type HerdrDisconnectedInfo,
  type HerdrSleepState,
  type HerdrSnapshot,
  type HerdrSnoozeState,
  type HerdrSpace,
  type HerdrTerminal,
  normalizeHerdrEngine,
  resolveHerdrDocTitle,
  unwrapHerdrShellArgv,
} from '../herdr.ts'
import type {
  HerdrSidebarAgentTone,
  HerdrSidebarStatusMarkKind,
  HerdrSidebarTerminalKind,
} from '../herdr-canonical.ts'
import { isSameOrSubpath, normalizeHerdrFolder } from '../herdr-space.ts'

const SHELL_NAMES = new Set([
  'shell',
  'zsh',
  'bash',
  'sh',
  'fish',
  'nu',
  'nushell',
  'pwsh',
  'tcsh',
  'csh',
  'ksh',
  'dash',
  'login',
])
const KNOWN_AGENT_ENGINES = new Set(['claude', 'agy', 'codex', 'pi', 'vela'])
const RUNTIME_INTERPRETERS = new Set(['node', 'bun', 'tsx', 'deno'])
const NON_SCRIPT_FLAGS = new Set(['-e', '--eval', '-p', '--print', '-c'])
const PYTHON_BIN_RE = /^python(?:\d+(?:\.\d+)*)?$/
const SCRIPT_EXT_RE = /\.(?:m|c)?[jt]sx?$/i
const SHORT_SUBCOMMAND_RE = /^[a-zA-Z0-9:_-]{1,24}$/
const LEADING_SPINNERS_RE = /^[✳✽✢✶✻✺⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⠐⠂⠈⠁]+\s*/u
const BRAND_SEPARATORS = '(?:\\s*[·•|]\\s*|:\\s+|\\s+[-—–]\\s+)'
const BRAND_PREFIX_PATTERNS = [
  new RegExp(
    `^(?:antigravity(?:\\s+cli)?|agy(?:\\s+cli)?)${BRAND_SEPARATORS}`,
    'i',
  ),
  new RegExp(`^(?:claude(?:\\s+code)?(?:\\s+cli)?)${BRAND_SEPARATORS}`, 'i'),
  new RegExp(`^(?:openai\\s+)?codex(?:\\s+cli)?${BRAND_SEPARATORS}`, 'i'),
  new RegExp(`^(?:pi(?:\\s+coding\\s+agent|\\s+cli)?)${BRAND_SEPARATORS}`, 'i'),
  new RegExp(`^vela(?:\\s+cli)?${BRAND_SEPARATORS}`, 'i'),
]
const THINKING_MSG_RE =
  /^(?:thinking|reasoning|planning|waiting|deliberating|pondering)\b/i
const WORKING_KIND_RE =
  /^(?:tool|command|exec|run|bash|shell|build|test|edit|write|read|search|task)\b/i

export const ATTENTION_RANK_BY_TONE: Record<HerdrSidebarAgentTone, number> = {
  waiting: 0,
  working: 1,
  unread: 2,
  idle: 3,
}

/** Returns the basename of a POSIX/Windows path without throwing on root or empty strings. */
export function pathBasename(rawPath: string): string {
  const trimmed = rawPath.replace(/[\\/]+$/, '')
  if (!trimmed) return rawPath || ''
  const normalized = trimmed.replaceAll('\\', '/')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

function normalizedScriptFromArgv(argv: readonly string[]): string | null {
  const effective = unwrapHerdrShellArgv(argv)
  const first = normalizeHerdrEngine(effective[0])
  if (!first) return null
  if (!RUNTIME_INTERPRETERS.has(first)) return first
  for (let i = 1; i < effective.length; i++) {
    const arg = effective[i]!
    if (NON_SCRIPT_FLAGS.has(arg) || arg === '--') return first
    if (!arg.startsWith('-')) return normalizeHerdrEngine(arg) ?? first
  }
  return first
}

/** Returns true when the terminal is a plain interactive shell with no detected agent or process. */
export function isPureShellTerminal(terminal: HerdrTerminal): boolean {
  const engine = normalizeHerdrEngine(terminal.engine)
  const fgArgv0 = terminal.foreground?.argv.length
    ? normalizeHerdrEngine(unwrapHerdrShellArgv(terminal.foreground.argv)[0])
    : null
  const fg =
    fgArgv0 && !SHELL_NAMES.has(fgArgv0)
      ? fgArgv0
      : normalizeHerdrEngine(terminal.foreground?.name)
  const statusApp = normalizeHerdrEngine(terminal.status?.app)
  if (statusApp && !SHELL_NAMES.has(statusApp)) return false
  if (engine && !SHELL_NAMES.has(engine)) return false
  if (fg && !SHELL_NAMES.has(fg)) return false
  const argv0 = normalizeHerdrEngine(unwrapHerdrShellArgv(terminal.argv)[0])
  if (argv0 && !SHELL_NAMES.has(argv0) && fg === null) return false
  return true
}

function isSleepingMarkerLabel(terminal: HerdrTerminal): boolean {
  const raw = terminal.labels[HERDR_SLEEPING_LABEL]?.trim().toLowerCase()
  return Boolean(raw && raw !== '0' && raw !== 'false')
}

function engineFromSessionLabels(terminal: HerdrTerminal): string | null {
  for (const key of ['vela.session', 'alma.session'] as const) {
    const raw = terminal.labels[key]?.trim()
    if (!raw) continue
    const sep = raw.indexOf(':')
    if (sep <= 0) continue
    const norm = normalizeHerdrEngine(raw.slice(0, sep))
    if (norm && KNOWN_AGENT_ENGINES.has(norm)) return norm
  }
  if (terminal.labels['pi.session_file']?.trim()) return 'pi'
  return null
}

/**
 * Classifies a Herdr terminal into `'shell'`, `'agent'`, or `'process'`.
 */
export function classifyTerminalKind(
  terminal: HerdrTerminal,
  sleepState?: HerdrSleepState,
  disconnectedInfo?: HerdrDisconnectedInfo,
): HerdrSidebarTerminalKind {
  if (sleepState || disconnectedInfo) return 'agent'
  if (
    isSleepingMarkerLabel(terminal) ||
    terminal.labels['vela.session']?.trim() ||
    terminal.labels['alma.session']?.trim() ||
    terminal.labels['pi.session_file']?.trim()
  ) {
    return 'agent'
  }
  if (isPureShellTerminal(terminal)) return 'shell'
  if (terminal.labels[HERDR_GUI_LAUNCH_LABEL] === '1') {
    return 'agent'
  }
  const candidates = [
    normalizeHerdrEngine(terminal.status?.app),
    normalizeHerdrEngine(terminal.engine),
    normalizeHerdrEngine(terminal.foreground?.name),
    terminal.foreground?.argv.length
      ? normalizedScriptFromArgv(terminal.foreground.argv)
      : null,
    normalizedScriptFromArgv(terminal.argv),
  ]
  for (const candidate of candidates) {
    if (candidate && KNOWN_AGENT_ENGINES.has(candidate)) return 'agent'
  }
  return 'process'
}

export function engineTagOf(
  terminal: HerdrTerminal,
  sleepState?: HerdrSleepState,
  disconnectedInfo?: HerdrDisconnectedInfo,
): string {
  if (sleepState) return sleepState.agent
  if (disconnectedInfo) return disconnectedInfo.agent
  const fromStatus = normalizeHerdrEngine(terminal.status?.app)
  if (fromStatus && !SHELL_NAMES.has(fromStatus)) return fromStatus
  const fromEngine = normalizeHerdrEngine(terminal.engine)
  if (fromEngine && !SHELL_NAMES.has(fromEngine)) return fromEngine
  const fromFg = normalizeHerdrEngine(terminal.foreground?.name)
  if (fromFg && !SHELL_NAMES.has(fromFg)) return fromFg
  const fromArgv = normalizeHerdrEngine(terminal.argv[0])
  if (fromArgv && !SHELL_NAMES.has(fromArgv)) return fromArgv
  const fromLabel = engineFromSessionLabels(terminal)
  if (fromLabel) return fromLabel
  return fromStatus ?? fromFg ?? fromArgv ?? fromEngine ?? 'shell'
}

function stripAgentTitlePrefix(rawTitle: string): string {
  const trimmed = rawTitle.trim()
  if (!trimmed) return ''
  let current = trimmed.replace(LEADING_SPINNERS_RE, '').trim()
  if (!current) current = trimmed
  for (const pattern of BRAND_PREFIX_PATTERNS) {
    const next = current.replace(pattern, '').trim()
    if (next && next !== current) return next
  }
  return current
}

function isShortSubcommand(token: string | undefined): token is string {
  return Boolean(
    token &&
      !token.startsWith('-') &&
      !token.includes('/') &&
      !token.includes('\\') &&
      SHORT_SUBCOMMAND_RE.test(token),
  )
}

export function processCommandLabel(terminal: HerdrTerminal): string {
  const argv = terminal.foreground?.argv.length
    ? terminal.foreground.argv
    : terminal.argv
  let binRaw = pathBasename(argv[0] ?? '')
  while (binRaw.startsWith('-')) binRaw = binRaw.slice(1)
  const binLower = binRaw.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '')

  if (PYTHON_BIN_RE.test(binLower)) {
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!
      if (arg === '-c') break
      if (arg === '-m') {
        const mod = argv[i + 1]?.trim()
        if (mod && !mod.startsWith('-')) return mod
        break
      }
      if (arg.startsWith('-m') && arg.length > 2) return arg.slice(2).trim()
    }
    for (let j = 1; j < argv.length; j++) {
      const arg = argv[j]!
      if (arg === '-c' || arg === '--') break
      if (arg.startsWith('-')) {
        if (arg === '-W' || arg === '-X') j++
        continue
      }
      const script = pathBasename(arg).trim()
      if (script) return script
    }
  } else if (RUNTIME_INTERPRETERS.has(binLower)) {
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!
      if (NON_SCRIPT_FLAGS.has(arg) || arg === '--') break
      if (arg.startsWith('-')) continue
      if (arg.includes('/') || arg.includes('\\') || SCRIPT_EXT_RE.test(arg)) {
        const stem = pathBasename(arg).replace(SCRIPT_EXT_RE, '').trim()
        if (stem) {
          const sub = argv[i + 1]
          return isShortSubcommand(sub) ? `${stem} ${sub}` : stem
        }
      }
      if (binLower === 'bun' && arg === 'run') {
        const sub = argv[i + 1]
        if (isShortSubcommand(sub)) return `bun ${sub}`
      }
      if (isShortSubcommand(arg)) return `${binLower} ${arg}`
      break
    }
  }

  const fgName = terminal.foreground?.name.trim()
  if (fgName) return fgName
  return binRaw || 'process'
}

export function processRuntimeTag(
  terminal: HerdrTerminal,
  title?: string,
): string {
  const argv = terminal.foreground?.argv.length
    ? terminal.foreground.argv
    : terminal.argv
  let binLower = pathBasename(argv[0] ?? '')
  while (binLower.startsWith('-')) binLower = binLower.slice(1)
  binLower = binLower.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '')
  const lowerTitle = (title ?? '').trim().toLowerCase()
  let tag = 'proc'
  if (PYTHON_BIN_RE.test(binLower)) {
    tag = 'python'
  } else if (RUNTIME_INTERPRETERS.has(binLower)) {
    tag = binLower
  }
  if (
    tag !== 'proc' &&
    (lowerTitle === tag || lowerTitle.startsWith(`${tag} `))
  ) {
    return 'proc'
  }
  return tag
}

export function displayTitleOf(
  terminal: HerdrTerminal,
  snapshot?: Pick<
    HerdrSnapshot,
    'docs' | 'sessionTitles' | 'sleeping' | 'disconnected'
  >,
  fallbackSessionTitle?: string,
): string {
  const custom = terminal.labels[HERDR_TITLE_LABEL]?.trim()
  if (custom) return custom
  const docTitle = resolveHerdrDocTitle(terminal, snapshot)
  if (docTitle) return docTitle
  const sessionTitle =
    snapshot?.sessionTitles?.[terminal.address]?.trim() ||
    fallbackSessionTitle?.trim()
  if (sessionTitle) return sessionTitle
  const kind = classifyTerminalKind(
    terminal,
    snapshot?.sleeping?.[terminal.address],
    snapshot?.disconnected?.[terminal.address],
  )
  const rawTitle = terminal.title.trim()
  const title =
    kind === 'agent' && rawTitle ? stripAgentTitlePrefix(rawTitle) : rawTitle
  if (title) return title
  const name = terminal.name?.trim()
  if (name) return name
  if (kind === 'process') return processCommandLabel(terminal)
  return (
    pathBasename(terminal.foreground?.cwd || terminal.cwd) || terminal.address
  )
}

export function isPinnedOf(terminal: HerdrTerminal): boolean {
  const raw = terminal.labels[HERDR_PINNED_LABEL]?.trim().toLowerCase()
  return Boolean(raw && raw !== '0' && raw !== 'false')
}

export type TerminalProjectionContext = {
  activeSubagents?: HerdrActiveSubagentsState
  sleeping?: HerdrSleepState
  snoozed?: HerdrSnoozeState
  disconnected?: HerdrDisconnectedInfo
}

export type SidebarSnapshotProjection = Pick<
  HerdrSnapshot,
  | 'docs'
  | 'sessionTitles'
  | 'sleeping'
  | 'snoozed'
  | 'activeSubagents'
  | 'disconnected'
>

export function terminalProjectionContext(
  terminal: HerdrTerminal,
  snapshot?: Pick<
    HerdrSnapshot,
    'sleeping' | 'snoozed' | 'activeSubagents' | 'disconnected'
  >,
): TerminalProjectionContext {
  const sleeping = snapshot?.sleeping?.[terminal.address]
  return {
    activeSubagents: snapshot?.activeSubagents?.[terminal.address],
    sleeping,
    snoozed: snapshot?.snoozed?.[terminal.address],
    disconnected: sleeping
      ? undefined
      : snapshot?.disconnected?.[terminal.address],
  }
}

/**
 * Returns true when a live, non-sleeping, non-snoozed, non-disconnected terminal
 * whose main loop is not blocked/errored still has active background subagents
 * or teammates.
 */
export function hasActiveSubagentWork(
  terminal: HerdrTerminal,
  context?: TerminalProjectionContext,
): boolean {
  if (!context?.activeSubagents || context.activeSubagents.count <= 0) {
    return false
  }
  if (
    terminal.state !== 'live' ||
    context.sleeping ||
    context.snoozed ||
    context.disconnected
  ) {
    return false
  }
  const state = terminal.status?.state
  return state !== 'blocked' && state !== 'error'
}

export function toneOf(
  terminal: HerdrTerminal,
  context?: TerminalProjectionContext,
): HerdrSidebarAgentTone {
  if (context?.disconnected) return 'waiting'
  const state = terminal.status?.state
  if (state === 'blocked' || state === 'error') return 'waiting'
  if (state === 'working' || hasActiveSubagentWork(terminal, context)) {
    return 'working'
  }
  const rawSeen = terminal.labels[HERDR_SEEN_LABEL]?.trim()
  if (rawSeen) {
    const seen = Number(rawSeen)
    if (Number.isFinite(seen) && terminal.turn > seen) return 'unread'
  }
  return 'idle'
}

export function statusMarkOf(
  terminal: HerdrTerminal,
  context?: TerminalProjectionContext,
): HerdrSidebarStatusMarkKind | null {
  if (context?.disconnected) return null
  const status = terminal.status
  if (status) {
    if (status.state === 'blocked' || status.state === 'error') return 'blocked'
    if (status.state === 'working') {
      const msg = status.msg?.trim() ?? ''
      const kind = status.kind?.trim() ?? ''
      const explicitThinking = Boolean(msg && THINKING_MSG_RE.test(msg))
      const hasConcreteWork =
        status.progress != null ||
        (Boolean(kind) && WORKING_KIND_RE.test(kind)) ||
        (Boolean(msg) && !explicitThinking) ||
        (Object.keys(terminal.records).length > 0 && !explicitThinking)
      return hasConcreteWork ? 'working' : 'thinking'
    }
  }
  if (hasActiveSubagentWork(terminal, context)) return 'working'
  return toneOf(terminal, context) === 'unread' ? 'done' : null
}

export function terminalActivityMsOf(terminal: HerdrTerminal): number {
  return Math.round(terminal.status_ms ?? terminal.created_ms ?? 0)
}

export function terminalCwdKey(terminal: HerdrTerminal): string {
  return normalizeHerdrFolder(terminal.foreground?.cwd || terminal.cwd)
}

export function computeEffectiveSpaceFolder(
  docSpace: HerdrSpace | undefined,
  terminals: readonly HerdrTerminal[],
): string | null {
  const docFolder = normalizeHerdrFolder(docSpace?.folder)
  const cwds = terminals.map(terminalCwdKey).filter((c) => c && c !== '/')
  if (cwds.length > 0) {
    if (
      docFolder &&
      docFolder !== '/' &&
      cwds.some((cwd) => isSameOrSubpath(cwd, docFolder))
    ) {
      return docFolder
    }
    const splitList = cwds.map((c) => c.split('/').filter(Boolean))
    const isAbs = cwds.every((c) => c.startsWith('/'))
    const minLen = Math.min(...splitList.map((parts) => parts.length))
    const common: string[] = []
    for (let i = 0; i < minLen; i++) {
      const seg = splitList[0]![i]!
      if (splitList.every((parts) => parts[i] === seg)) common.push(seg)
      else break
    }
    if (
      common.length >= 2 ||
      (common.length >= 1 && common.length === minLen)
    ) {
      return isAbs ? `/${common.join('/')}` : common.join('/')
    }
    if (docFolder && docFolder !== '/') return docFolder
    return cwds.reduce((best, cur) => (cur.length < best.length ? cur : best))
  }
  return docFolder || null
}

function whereSpaceSegment(terminal: HerdrTerminal): string | undefined {
  const where = terminal.labels.where?.trim()
  if (where) {
    const slash = where.indexOf('/')
    const seg = (slash >= 0 ? where.slice(0, slash) : where).trim()
    if (seg) return seg
  }
  const legacyWhere = terminal.labels['herdr.where']?.trim()
  if (!legacyWhere) return undefined
  const idx = legacyWhere.indexOf(':')
  const seg = (idx >= 0 ? legacyWhere.slice(0, idx) : legacyWhere).trim()
  return seg || undefined
}

export function resolveSpaceName(
  docSpace: HerdrSpace | undefined,
  terminals: readonly HerdrTerminal[],
  effectiveFolder: string | null,
  fallbackId: string,
): string {
  const explicit = docSpace?.name.trim()
  if (explicit) return explicit
  for (const terminal of terminals) {
    const seg = whereSpaceSegment(terminal)
    if (seg) return seg
  }
  if (effectiveFolder) {
    const base = pathBasename(effectiveFolder).trim()
    if (base) return base
  }
  for (const terminal of terminals) {
    const base = pathBasename(terminal.foreground?.cwd || terminal.cwd).trim()
    if (base) return base
  }
  if (docSpace?.folder) {
    const base = pathBasename(docSpace.folder).trim()
    if (base) return base
  }
  return fallbackId || 'Workspace'
}
