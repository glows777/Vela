/**
 * Allowlisted terminal emulator catalog for macOS and Linux detection and external folder launch.
 */

import type { KnownTerminalAppId } from '../../shared/terminal-profile.ts'

export type MacTerminalSpec = {
  id: KnownTerminalAppId
  name: string
  bundleId: string
  /** Candidate `.app` bundle directory names under `/Applications` and `~/Applications`. */
  appNames: readonly string[]
  /** Additional fixed system paths (e.g. `/System/Applications/Utilities/Terminal.app`). */
  systemPaths?: readonly string[]
  /** Lowercased `$TERM_PROGRAM` identifiers that map to this terminal. */
  termPrograms: readonly string[]
}

export type LinuxTerminalSpec = {
  id: KnownTerminalAppId
  name: string
  /** Executable basename on `PATH`. */
  bin: string
  /** Desktop entry basenames (without `.desktop`) seen in `xdg-terminals.list`. */
  desktopIds: readonly string[]
  /** Strict argv builder (never shell-interpolated) to open a directory. */
  openArgs: (dirPath: string) => readonly string[]
}

export const MAC_TERMINAL_SPECS: readonly MacTerminalSpec[] = [
  {
    id: 'kaku',
    name: 'Kaku',
    bundleId: 'fun.tw93.kaku',
    appNames: ['Kaku.app'],
    termPrograms: ['kaku'],
  },
  {
    id: 'ghostty',
    name: 'Ghostty',
    bundleId: 'com.mitchellh.ghostty',
    appNames: ['Ghostty.app'],
    termPrograms: ['ghostty'],
  },
  {
    id: 'iterm2',
    name: 'iTerm2',
    bundleId: 'com.googlecode.iterm2',
    appNames: ['iTerm.app', 'iTerm2.app'],
    termPrograms: ['iterm.app', 'iterm2'],
  },
  {
    id: 'wezterm',
    name: 'WezTerm',
    bundleId: 'com.github.wez.wezterm',
    appNames: ['WezTerm.app'],
    termPrograms: ['wezterm'],
  },
  {
    id: 'warp',
    name: 'Warp',
    bundleId: 'dev.warp.Warp-Stable',
    appNames: ['Warp.app'],
    termPrograms: ['warpterminal', 'warp'],
  },
  {
    id: 'kitty',
    name: 'Kitty',
    bundleId: 'net.kovidgoyal.kitty',
    appNames: ['kitty.app', 'Kitty.app'],
    termPrograms: ['kitty'],
  },
  {
    id: 'alacritty',
    name: 'Alacritty',
    bundleId: 'org.alacritty',
    appNames: ['Alacritty.app'],
    termPrograms: ['alacritty'],
  },
  {
    id: 'terminal',
    name: 'Terminal',
    bundleId: 'com.apple.Terminal',
    appNames: ['Terminal.app'],
    systemPaths: ['/System/Applications/Utilities/Terminal.app'],
    termPrograms: ['apple_terminal', 'terminal'],
  },
] as const

export const LINUX_TERMINAL_SPECS: readonly LinuxTerminalSpec[] = [
  {
    id: 'ghostty',
    name: 'Ghostty',
    bin: 'ghostty',
    desktopIds: ['com.mitchellh.ghostty', 'ghostty'],
    openArgs: (dirPath) => [`--working-directory=${dirPath}`],
  },
  {
    id: 'kitty',
    name: 'Kitty',
    bin: 'kitty',
    desktopIds: ['kitty'],
    openArgs: (dirPath) => ['--directory', dirPath],
  },
  {
    id: 'alacritty',
    name: 'Alacritty',
    bin: 'alacritty',
    desktopIds: ['alacritty', 'org.alacritty'],
    openArgs: (dirPath) => ['--working-directory', dirPath],
  },
  {
    id: 'wezterm',
    name: 'WezTerm',
    bin: 'wezterm',
    desktopIds: ['org.wezfurlong.wezterm', 'wezterm'],
    openArgs: (dirPath) => ['start', '--cwd', dirPath],
  },
  {
    id: 'gnome-terminal',
    name: 'GNOME Terminal',
    bin: 'gnome-terminal',
    desktopIds: ['org.gnome.terminal', 'gnome-terminal'],
    openArgs: (dirPath) => ['--working-directory', dirPath],
  },
  {
    id: 'konsole',
    name: 'Konsole',
    bin: 'konsole',
    desktopIds: ['org.kde.konsole', 'konsole'],
    openArgs: (dirPath) => ['--workdir', dirPath],
  },
  {
    id: 'xterm',
    name: 'xterm',
    bin: 'xterm',
    desktopIds: ['xterm', 'uxterm'],
    openArgs: () => [],
  },
] as const

export const MAC_FALLBACK_TERMINAL = MAC_TERMINAL_SPECS.find(
  (spec) => spec.id === 'terminal',
)!

export const LINUX_FALLBACK_TERMINAL = LINUX_TERMINAL_SPECS.find(
  (spec) => spec.id === 'xterm',
)!

export function findMacTerminalByBundleId(
  bundleId: string | undefined,
): MacTerminalSpec | undefined {
  const normalized = bundleId?.trim().toLowerCase()
  if (!normalized) return undefined
  return MAC_TERMINAL_SPECS.find(
    (spec) => spec.bundleId.toLowerCase() === normalized,
  )
}

export function findMacTerminalByTermProgram(
  termProgram: string | undefined,
): MacTerminalSpec | undefined {
  const normalized = termProgram?.trim().toLowerCase()
  if (!normalized) return undefined
  return MAC_TERMINAL_SPECS.find((spec) =>
    spec.termPrograms.includes(normalized),
  )
}

export function findMacTerminalById(
  id: KnownTerminalAppId,
): MacTerminalSpec | undefined {
  return MAC_TERMINAL_SPECS.find((spec) => spec.id === id)
}

export function findLinuxTerminalById(
  id: KnownTerminalAppId,
): LinuxTerminalSpec | undefined {
  return LINUX_TERMINAL_SPECS.find((spec) => spec.id === id)
}

export function findLinuxTerminalByCommand(
  command: string | undefined,
): LinuxTerminalSpec | undefined {
  const trimmed = command?.trim()
  if (!trimmed) return undefined
  const base = trimmed.split('/').pop()?.toLowerCase()
  if (!base) return undefined
  return LINUX_TERMINAL_SPECS.find((spec) => spec.bin === base)
}

export function findLinuxTerminalByDesktopId(
  entry: string | undefined,
): LinuxTerminalSpec | undefined {
  const normalized = entry
    ?.trim()
    .toLowerCase()
    .replace(/\.desktop$/, '')
  if (!normalized) return undefined
  return LINUX_TERMINAL_SPECS.find((spec) =>
    spec.desktopIds.includes(normalized),
  )
}
