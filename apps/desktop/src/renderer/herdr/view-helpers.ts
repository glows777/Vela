/** Pure view helpers for `HerdrChatView`, `SidebarAgents`, and `TerminalPane`. */

import {
  HERDR_GUI_LAUNCH_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
  resolveHerdrDocTitle,
  unwrapHerdrShellArgv,
} from '../../shared/herdr.ts'
import { stripAgentTitlePrefix } from '../components/agent-icon.tsx'

export const HERDR_DRAWER_MIN_WIDTH = 416
export const HERDR_DRAWER_NARROW_MIN_WIDTH = 280
export const HERDR_DRAWER_MAX_WIDTH = 480
export const HERDR_DRAWER_DEFAULT_WIDTH = 448
const HERDR_MAIN_MIN_WIDTH = 300

export type HerdrDrawerTab = 'changes' | 'terminal'
export type HerdrTerminalKind = 'agent' | 'process' | 'shell'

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

const ENGINE_DISPLAY_NAMES: Readonly<Record<string, string>> = {
  claude: 'claude',
  codex: 'codex',
  pi: 'pi',
  agy: 'agy',
  vela: 'vela',
}

/**
 * Clamps the right drawer width to the 416-480px spec band on wide viewports,
 * shrinking down to `HERDR_DRAWER_NARROW_MIN_WIDTH` on narrow containers (e.g. 800x600)
 * so the main chat column keeps at least `HERDR_MAIN_MIN_WIDTH` without clipping topbar controls.
 */
export function clampHerdrDrawerWidth(
  width: number,
  containerWidth?: number,
): number {
  const finite = Number.isFinite(width)
    ? Math.round(width)
    : HERDR_DRAWER_DEFAULT_WIDTH
  if (typeof containerWidth !== 'number' || !Number.isFinite(containerWidth)) {
    return Math.max(
      HERDR_DRAWER_MIN_WIDTH,
      Math.min(finite, HERDR_DRAWER_MAX_WIDTH),
    )
  }
  const roomForDrawer = Math.floor(containerWidth - HERDR_MAIN_MIN_WIDTH)
  const pctCap = Math.floor(containerWidth * 0.55)
  const max = Math.min(
    HERDR_DRAWER_MAX_WIDTH,
    Math.max(0, roomForDrawer),
    pctCap,
  )
  if (max <= 0) return HERDR_DRAWER_NARROW_MIN_WIDTH
  const min =
    max >= HERDR_DRAWER_MIN_WIDTH
      ? HERDR_DRAWER_MIN_WIDTH
      : Math.min(HERDR_DRAWER_NARROW_MIN_WIDTH, max)
  return Math.max(min, Math.min(finite, max))
}

/** Returns the basename of a POSIX/Windows path without throwing on root or empty strings. */
export function pathBasename(rawPath: string): string {
  const trimmed = rawPath.replace(/[\\/]+$/, '')
  if (!trimmed) return rawPath || ''
  const normalized = trimmed.replaceAll('\\', '/')
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

/** Resolves the normalized engine identifier for a Herdr terminal (or `undefined` if unknown). */
export function detectHerdrTerminalEngine(
  terminal: HerdrTerminal,
): string | undefined {
  return (
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(terminal.foreground?.name) ??
    normalizeHerdrEngine(terminal.argv[0]) ??
    undefined
  )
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
  if (argv0 && !SHELL_NAMES.has(argv0) && !fg) return false
  return true
}

function normalizedScriptFromArgv(argv: readonly string[]): string | null {
  const effective = unwrapHerdrShellArgv(argv)
  if (effective.length === 0) return null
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

/**
 * Classifies a Herdr terminal into:
 * - `'shell'`: plain interactive shell (`zsh`, `bash`, `fish`, etc.)
 * - `'agent'`: known AI coding agent (`claude`, `agy`, `codex`, `pi`, `vela`) or explicit session/GUI label
 * - `'process'`: any other non-shell running command (`nr`, `python -m ...`, `vite`, `cargo`, etc.)
 */
export function classifyHerdrTerminal(
  terminal: HerdrTerminal,
): HerdrTerminalKind {
  if (isPureShellTerminal(terminal)) return 'shell'
  if (
    terminal.labels[HERDR_GUI_LAUNCH_LABEL] === '1' ||
    terminal.labels['vela.session'] ||
    terminal.labels['alma.session'] ||
    terminal.labels['pi.session_file']
  ) {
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

function isShortSubcommand(token: string | undefined): token is string {
  return Boolean(
    token &&
      !token.startsWith('-') &&
      !token.includes('/') &&
      !token.includes('\\') &&
      SHORT_SUBCOMMAND_RE.test(token),
  )
}

/**
 * Extracts a crisp, human-meaningful command or module label for non-AI `'process'` terminals:
 * - `python`/`python3 -m <module>` -> `<module>` (e.g. `pipecat_gateway.app`)
 * - `node`/`bun`/`tsx`/`deno <script> [subcmd]` -> `<scriptBasename> [subcmd]` (e.g. `nr`, `vite dev`)
 * - fallback: `foreground.name` / `pathBasename(argv[0])` / `'process'`
 */
export function herdrProcessCommandLabel(terminal: HerdrTerminal): string {
  const argv = terminal.foreground?.argv.length
    ? terminal.foreground.argv
    : terminal.argv
  const binRaw = pathBasename(argv[0] ?? '').replace(/^-+/, '')
  const binLower = binRaw.toLowerCase().replace(/\.(?:exe|cmd|bat)$/i, '')

  if (PYTHON_BIN_RE.test(binLower)) {
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!
      if (arg === '-c') break
      if (arg === '-m') {
        const mod = argv[i + 1]?.trim()
        if (mod && !mod.startsWith('-')) return mod
        break
      }
      if (arg.startsWith('-m') && arg.length > 2) {
        return arg.slice(2).trim()
      }
    }
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i]!
      if (arg === '-c' || arg === '--') break
      if (arg.startsWith('-')) {
        if (arg === '-W' || arg === '-X') i++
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
      const isScriptPath =
        arg.includes('/') || arg.includes('\\') || SCRIPT_EXT_RE.test(arg)
      if (isScriptPath) {
        const stem = pathBasename(arg).replace(SCRIPT_EXT_RE, '').trim()
        if (stem) {
          const next = argv[i + 1]
          return isShortSubcommand(next) ? `${stem} ${next}` : stem
        }
      }
      if (binLower === 'bun' && arg === 'run') {
        const next = argv[i + 1]
        if (isShortSubcommand(next)) return `bun ${next}`
      }
      if (isShortSubcommand(arg)) return `${binLower} ${arg}`
      break
    }
  }

  const fgName = terminal.foreground?.name?.trim()
  if (fgName) return fgName
  if (binRaw) return binRaw
  return 'process'
}

/** Returns a subtle runtime tag (`node`, `python`, `bun`, `proc`) for `'process'` sidebar rows. */
export function herdrProcessRuntimeTag(
  terminal: HerdrTerminal,
  title?: string,
): string {
  const argv = terminal.foreground?.argv.length
    ? terminal.foreground.argv
    : terminal.argv
  const binLower = pathBasename(argv[0] ?? '')
    .replace(/^-+/, '')
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, '')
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

/**
 * Resolves the display title for a Herdr terminal:
 * 1. Explicit Vela rename (`vela.title`)
 * 2. Explicit `Herdr.app` doc rename (`pane.title` -> single-pane `tab.name`)
 * 3. Auto-resolved session title (`snapshot.sessionTitles[address]`)
 * 4. Terminal OSC window title (`terminal.title`)
 * 5. Explicit terminal name (`terminal.name`)
 * 6. Process command label (for non-AI `'process'` terminals)
 * 7. `basename(cwd) || address`
 */
export function herdrTerminalTitle(
  terminal: HerdrTerminal,
  snapshot?: Pick<HerdrSnapshot, 'docs' | 'sessionTitles'>,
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
  const kind = classifyHerdrTerminal(terminal)
  const rawTitle = terminal.title.trim()
  const title =
    kind === 'agent' && rawTitle ? stripAgentTitlePrefix(rawTitle) : rawTitle
  if (title) return title
  const name = terminal.name?.trim()
  if (name) return name
  if (kind === 'process') {
    return herdrProcessCommandLabel(terminal)
  }
  const cwdBase = pathBasename(terminal.foreground?.cwd || terminal.cwd)
  return cwdBase || terminal.address
}

/** Formats the read-only bottom-left engine summary shown in the Herdr Composer toolbar. */
export function formatHerdrEngineLabel(terminal: HerdrTerminal): string {
  const raw =
    normalizeHerdrEngine(terminal.status?.app) ??
    normalizeHerdrEngine(terminal.engine) ??
    normalizeHerdrEngine(terminal.foreground?.name)
  const label = raw ? (ENGINE_DISPLAY_NAMES[raw] ?? raw) : 'agent'
  return `${label} · via herdr-core`
}

/** Sanitizes an attachment filename into a plain filename accepted by `terminal.put`. */
export function sanitizePutFilename(name: string): string {
  const base = pathBasename(name)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip NUL and C0 controls from filenames
    .replace(/[\x00-\x1f\x7f/\\]/g, '_')
    .trim()
  if (!base || base === '.' || base === '..') return 'attachment'
  return base.slice(0, 200)
}

/** Formats a shortened cwd path for the Herdr topbar subtitle. */
export function formatHerdrCwd(cwd: string): string {
  if (!cwd) return ''
  const parts = cwd.replaceAll('\\', '/').split('/').filter(Boolean)
  if (parts.length <= 2) return cwd
  return `…/${parts.slice(-2).join('/')}`
}
