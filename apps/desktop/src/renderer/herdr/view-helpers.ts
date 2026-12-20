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

export const HERDR_DRAWER_MIN_WIDTH = 280
export const HERDR_DRAWER_DEFAULT_WIDTH = 448
export const HERDR_DRAWER_WIDE_BREAKPOINT = 580
export const HERDR_DRAWER_WIDTH_STORAGE_KEY = 'vela.herdr.drawerWidth'
const HERDR_MAIN_MIN_WIDTH = 300
const HERDR_DRAWER_MAX_RATIO = 0.8
const HERDR_DRAWER_FALLBACK_MAX_WIDTH = 1200
const HERDR_DRAWER_PERSIST_MAX_WIDTH = 4000
const STRICT_INT_RE = /^\d+$/

export type HerdrDrawerTab = 'artifacts' | 'change' | 'commit' | 'files'
export type HerdrViewMode = 'chat' | 'terminal'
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
 * Computes the maximum right drawer width for the current chat shell width:
 * allows wide dragging up to ~80% of wide viewports while always preserving at
 * least `HERDR_MAIN_MIN_WIDTH` so the main chat topbar never clips.
 */
export function maxHerdrDrawerWidth(containerWidth?: number): number {
  if (
    typeof containerWidth !== 'number' ||
    !Number.isFinite(containerWidth) ||
    containerWidth <= 0
  ) {
    return HERDR_DRAWER_FALLBACK_MAX_WIDTH
  }
  const roomForDrawer = Math.round(containerWidth - HERDR_MAIN_MIN_WIDTH)
  const pctCap = Math.round(containerWidth * HERDR_DRAWER_MAX_RATIO)
  const max = Math.min(Math.max(0, roomForDrawer), pctCap)
  return max > 0 ? max : HERDR_DRAWER_MIN_WIDTH
}

/**
 * Clamps the right drawer width between `HERDR_DRAWER_MIN_WIDTH` (280px) and the
 * dynamic viewport maximum so wide viewports can drag freely while narrow windows
 * (e.g. 800x600) still keep at least `HERDR_MAIN_MIN_WIDTH` for the main chat pane.
 */
export function clampHerdrDrawerWidth(
  width: number,
  containerWidth?: number,
): number {
  const finite = Number.isFinite(width)
    ? Math.round(width)
    : HERDR_DRAWER_DEFAULT_WIDTH
  const max = maxHerdrDrawerWidth(containerWidth)
  const min = Math.min(HERDR_DRAWER_MIN_WIDTH, max)
  return Math.max(min, Math.min(finite, max))
}

/** Reads the user-dragged right drawer width from `localStorage`, defaulting to `448px`. */
export function loadHerdrDrawerWidth(): number {
  if (typeof localStorage === 'undefined') return HERDR_DRAWER_DEFAULT_WIDTH
  try {
    const raw = localStorage.getItem(HERDR_DRAWER_WIDTH_STORAGE_KEY)
    if (!raw) return HERDR_DRAWER_DEFAULT_WIDTH
    const trimmed = raw.trim()
    if (!STRICT_INT_RE.test(trimmed)) {
      localStorage.removeItem(HERDR_DRAWER_WIDTH_STORAGE_KEY)
      return HERDR_DRAWER_DEFAULT_WIDTH
    }
    const parsed = Number.parseInt(trimmed, 10)
    if (
      !Number.isFinite(parsed) ||
      parsed < HERDR_DRAWER_MIN_WIDTH ||
      parsed > HERDR_DRAWER_PERSIST_MAX_WIDTH
    ) {
      localStorage.removeItem(HERDR_DRAWER_WIDTH_STORAGE_KEY)
      return HERDR_DRAWER_DEFAULT_WIDTH
    }
    return parsed
  } catch {
    return HERDR_DRAWER_DEFAULT_WIDTH
  }
}

/** Persists the user-dragged right drawer width (or clears it back to default when `null`). */
export function saveHerdrDrawerWidth(width: number | null): void {
  if (typeof localStorage === 'undefined') return
  try {
    if (width === null) {
      localStorage.removeItem(HERDR_DRAWER_WIDTH_STORAGE_KEY)
    } else if (Number.isFinite(width)) {
      localStorage.setItem(
        HERDR_DRAWER_WIDTH_STORAGE_KEY,
        String(Math.max(HERDR_DRAWER_MIN_WIDTH, Math.round(width))),
      )
    }
  } catch {
    // Ignore storage quota or security errors safely.
  }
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
