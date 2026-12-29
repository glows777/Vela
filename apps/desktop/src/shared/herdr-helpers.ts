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

/** Unwraps shell-wrapped Herdr launch argv back to `[cmd, ...]`, leaving plain shells intact. */
export function unwrapHerdrShellArgv(
  argv: readonly string[],
): readonly string[] {
  if (argv.length < 5) return argv
  const shell = normalizeHerdrEngine(argv[0])
  if (!shell || !WRAPPER_SHELLS.has(shell)) return argv
  const flag = argv[1]
  const script = argv[2]
  if (!flag || !SHELL_C_FLAG_RE.test(flag)) return argv
  if (!script || !SHELL_WRAPPER_ARGS_RE.test(script)) return argv
  return argv.slice(4)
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
