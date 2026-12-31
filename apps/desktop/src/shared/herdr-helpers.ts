/**
 * Pure Herdr engine-id normalization, shell-argv unwrapping, machine-address
 * parsing, and `Herdr.app` layout doc title lookup helpers.
 */

import type {
  HerdrAppDoc,
  HerdrSnapshot,
  HerdrSpace,
  HerdrTab,
  HerdrTabPane,
  HerdrTerminal,
} from './herdr-types.ts'

const ENGINE_ALIASES: Readonly<Record<string, string>> = {
  'claude-code': 'claude',
  antigravity: 'agy',
  'antigravity-cli': 'agy',
  'kimi-code': 'kimi',
  'qwen-code': 'qwen',
  'grok-build': 'grok',
  'command-code': 'cmd',
  commandcode: 'cmd',
}

/** Normalizes a reported OSC 7501 app name or executable path to a canonical engine id. */
export function normalizeHerdrEngine(
  raw: string | null | undefined,
): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const normalized = trimmed.replaceAll('\\', '/')
  const base = normalized.slice(normalized.lastIndexOf('/') + 1)
  const stripped = base
    .replace(/^-+/, '')
    .replace(/\.(?:exe|cmd|js|mjs|cjs)$/i, '')
    .toLowerCase()
  if (!stripped) return null
  return Object.hasOwn(ENGINE_ALIASES, stripped)
    ? ENGINE_ALIASES[stripped]!
    : stripped
}

const WRAPPER_SHELLS = new Set([
  'sh',
  'zsh',
  'bash',
  'dash',
  'ksh',
  'ash',
  'fish',
])
const SHELL_C_FLAG_RE = /^-[a-zA-Z]*c[a-zA-Z]*$/
const SHELL_WRAPPER_ARGS_RE = /\$(?:[@*1]|argv\b)/
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=(.*)$/
const SHELL_UNSAFE_OPERATOR_CHARS = new Set([';', '&', '|', '>', '<', '`'])
const UNWRAPPABLE_INLINE_ENGINES = new Set([
  'claude',
  'agy',
  'codex',
  'pi',
  'vela',
  'kimi',
  'qwen',
  'grok',
  'cmd',
])
const INLINE_RUNTIME_WRAPPERS = new Set(['node', 'bun', 'tsx', 'deno'])

function isUnwrappableInlineCommand(command: readonly string[]): boolean {
  const first = normalizeHerdrEngine(command[0])
  if (!first) return false
  if (UNWRAPPABLE_INLINE_ENGINES.has(first)) return true
  if (!INLINE_RUNTIME_WRAPPERS.has(first)) return false
  for (let i = 1; i < command.length; i++) {
    const arg = command[i]!
    if (
      arg === '--' ||
      arg === '-e' ||
      arg === '--eval' ||
      arg === '-p' ||
      arg === '--print'
    ) {
      return false
    }
    if (!arg.startsWith('-')) {
      const script = normalizeHerdrEngine(arg)
      return Boolean(script && UNWRAPPABLE_INLINE_ENGINES.has(script))
    }
  }
  return false
}

/**
 * Tokenizes a shell command string with single/double quotes and backslash escapes.
 * When `strictSingleCommand` is true (default), refuses unquoted chaining, piping,
 * redirection, newlines, command substitution (`$(...)` / backticks), or unclosed quotes.
 */
export function splitShellWords(
  command: string,
  strictSingleCommand = true,
): string[] | null {
  const trimmed = command.trim()
  if (!trimmed) return strictSingleCommand ? null : []
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  let hasToken = false

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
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
      if (ch === quote) {
        quote = null
      } else {
        if (
          strictSingleCommand &&
          quote === '"' &&
          (ch === '`' || (ch === '$' && trimmed[i + 1] === '('))
        ) {
          return null
        }
        current += ch
      }
      continue
    }
    if (
      strictSingleCommand &&
      (ch === '\n' ||
        ch === '\r' ||
        SHELL_UNSAFE_OPERATOR_CHARS.has(ch) ||
        (ch === '$' && trimmed[i + 1] === '('))
    ) {
      return null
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
  if (strictSingleCommand && (quote !== null || escaped)) return null
  if (hasToken) tokens.push(current)
  return !strictSingleCommand || tokens.length > 0 ? tokens : null
}

function splitSimpleShellCommand(command: string): string[] | null {
  return splitShellWords(command, true)
}

function parseThreeArgShellTokens(
  argv: readonly string[],
): { env: Record<string, string>; command: string[] } | null {
  if (argv.length !== 3) return null
  const shell = normalizeHerdrEngine(argv[0])
  if (!shell || !WRAPPER_SHELLS.has(shell)) return null
  const flag = argv[1]
  const script = argv[2]
  if (!flag || !SHELL_C_FLAG_RE.test(flag) || !script) return null
  const tokens = splitSimpleShellCommand(script)
  if (!tokens) return null
  let idx = 0
  if (tokens[idx] === 'exec') idx++
  const env: Record<string, string> = {}
  while (idx < tokens.length) {
    const match = ENV_ASSIGN_RE.exec(tokens[idx]!)
    if (!match) break
    const eq = tokens[idx]!.indexOf('=')
    env[tokens[idx]!.slice(0, eq)] = match[1]!
    idx++
  }
  if (tokens[idx] === 'exec') idx++
  const command = tokens.slice(idx)
  return command.length > 0 && isUnwrappableInlineCommand(command)
    ? { env, command }
    : null
}

/** Extracts leading `VAR=val` inline env assignments from a 3-arg `sh -c "VAR=val cmd ..."` wrapper. */
export function extractInlineShellEnv(
  argv: readonly string[],
): Record<string, string> {
  return parseThreeArgShellTokens(argv)?.env ?? {}
}

/** Unwraps shell-wrapped Herdr launch argv back to `[cmd, ...]`, leaving plain shells and compound scripts intact. */
export function unwrapHerdrShellArgv(
  argv: readonly string[],
): readonly string[] {
  if (argv.length === 3) {
    return parseThreeArgShellTokens(argv)?.command ?? argv
  }
  if (argv.length < 5) return argv
  const shell = normalizeHerdrEngine(argv[0])
  if (!shell || !WRAPPER_SHELLS.has(shell)) return argv
  const flag = argv[1]
  const script = argv[2]
  if (!flag || !SHELL_C_FLAG_RE.test(flag)) return argv
  if (!script || !SHELL_WRAPPER_ARGS_RE.test(script)) return argv
  return argv.slice(4)
}

/** Returns true when `argv` launches an engine in explicit ephemeral / no-session-saved mode. */
export function isUnsavedSessionArgv(
  engine: string | null | undefined,
  argv: readonly string[],
): boolean {
  const effective = unwrapHerdrShellArgv(argv)
  if (effective.length < 2) return false
  const resolved =
    normalizeHerdrEngine(engine) ?? normalizeHerdrEngine(effective[0])
  const targetFlag =
    resolved === 'pi'
      ? '--no-session'
      : resolved === 'claude'
        ? '--no-session-persistence'
        : null
  if (!targetFlag) return false
  for (let i = 1; i < effective.length; i++) {
    const arg = effective[i]!
    if (arg === '--') break
    if (arg === targetFlag) return true
  }
  return false
}

/** Extracts the `<machine>` prefix from a remote terminal address (`rohan/t7`), or `null` for local. */
export function terminalMachineOf(address: string): string | null {
  const slash = address.indexOf('/')
  return slash > 0 ? address.slice(0, slash) : null
}

const DEFAULT_NUMERIC_TAB_NAME_RE = /^\d+$/

/** Looks up a terminal's `Herdr.app` layout entry (pane metadata and enclosing tab). */
export function findHerdrDocEntry(
  address: string,
  machine: string | null,
  docs: Readonly<Record<string, HerdrAppDoc>> | undefined,
  localOnly = false,
):
  | { docKey: string; space: HerdrSpace; pane?: HerdrTabPane; tab: HerdrTab }
  | undefined {
  if (!docs) return undefined
  const machineKey = machine ?? ''
  const order = localOnly ? [''] : machineKey === '' ? [''] : [machineKey, '']
  for (const key of order) {
    const doc = docs[key]
    if (!doc) continue
    for (const space of doc.spaces) {
      for (const tab of space.tabs) {
        const pane = tab.panes?.[address]
        if (pane || tab.terminals.includes(address)) {
          return { docKey: key, space, pane, tab }
        }
      }
    }
  }
  return undefined
}

/** Resolves an explicit `Herdr.app` pane or non-numeric single-pane tab title for `terminal`. */
export function resolveHerdrDocTitle(
  terminal: Pick<HerdrTerminal, 'address' | 'machine'>,
  snapshot?: Pick<HerdrSnapshot, 'docs'>,
): string | undefined {
  const entry = findHerdrDocEntry(
    terminal.address,
    terminal.machine,
    snapshot?.docs,
  )
  if (!entry) return undefined
  const paneTitle = entry.pane?.title?.trim()
  if (paneTitle) return paneTitle
  if (entry.tab.terminals.length === 1) {
    const tabName = entry.tab.name.trim()
    if (tabName && !DEFAULT_NUMERIC_TAB_NAME_RE.test(tabName)) return tabName
  }
  return undefined
}
