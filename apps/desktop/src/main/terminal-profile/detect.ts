/**
 * Cross-platform allowlisted default terminal detection, installed app probing,
 * and static Nerd Font discovery. All filesystem/env/plist access is injectable
 * so unit tests remain 100% isolated from the live host home directory.
 */

import {
  accessSync,
  constants,
  existsSync,
  readdirSync,
  readFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import type {
  DetectedTerminalApp,
  KnownTerminalAppId,
  TerminalAppId,
  TerminalDetectionSource,
} from '../../shared/terminal-profile.ts'
import {
  isPlistDict,
  type PlistFileReader,
  type PlistValue,
  readMacPlistFile,
} from './plist.ts'
import {
  findLinuxTerminalByCommand,
  findLinuxTerminalByDesktopId,
  findMacTerminalByBundleId,
  findMacTerminalByTermProgram,
  LINUX_FALLBACK_TERMINAL,
  LINUX_TERMINAL_SPECS,
  MAC_FALLBACK_TERMINAL,
  MAC_TERMINAL_SPECS,
  type MacTerminalSpec,
} from './registry.ts'

export type TerminalDetectEnv = {
  platform?: NodeJS.Platform
  home?: string
  env?: Record<string, string | undefined>
  /** Override macOS `.app` search directories (default `['/Applications', '<home>/Applications']`). */
  macAppDirs?: readonly string[]
  /** Override font directories scanned for Nerd Font fallback. */
  fontDirs?: readonly string[]
  pathExists?: (targetPath: string) => boolean
  readTextFile?: (targetPath: string) => string | null
  readDirNames?: (dirPath: string) => string[]
  findExecutableOnPath?: (bin: string) => string | undefined
  readPlistFile?: PlistFileReader
}

export type TerminalDetectionResult = {
  installedApps: DetectedTerminalApp[]
  detectedDefaultApp: DetectedTerminalApp
  detectedSource: Exclude<TerminalDetectionSource, 'preference'>
  resolvedApp: DetectedTerminalApp
  resolutionSource: TerminalDetectionSource
}

function defaultReadTextFile(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

function defaultReadDirNames(dirPath: string): string[] {
  try {
    return readdirSync(dirPath)
  } catch {
    return []
  }
}

function defaultFindExecutableOnPath(
  bin: string,
  env: Record<string, string | undefined>,
): string | undefined {
  const pathEnv = env.PATH ?? ''
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, bin)
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      // Continue scanning PATH.
    }
  }
  return undefined
}

function resolveMacAppPath(
  spec: MacTerminalSpec,
  appDirs: readonly string[],
  pathExists: (targetPath: string) => boolean,
): string | undefined {
  for (const dir of appDirs) {
    for (const appName of spec.appNames) {
      const candidate = join(dir, appName)
      if (pathExists(candidate)) return candidate
    }
  }
  return undefined
}

/** Extracts the LaunchServices bundle ID registered for shell scripts or `.command` files. */
export function extractLaunchServicesTerminalBundleId(
  plist: PlistValue | null,
): string | undefined {
  if (!isPlistDict(plist)) return undefined
  const handlers = plist.LSHandlers
  if (!Array.isArray(handlers)) return undefined

  let commandFallback: string | undefined
  for (const rawHandler of handlers) {
    if (!isPlistDict(rawHandler)) continue
    const role =
      (typeof rawHandler.LSHandlerRoleAll === 'string' &&
        rawHandler.LSHandlerRoleAll.trim()) ||
      (typeof rawHandler.LSHandlerRoleShell === 'string' &&
        rawHandler.LSHandlerRoleShell.trim()) ||
      (typeof rawHandler.LSHandlerRoleViewer === 'string' &&
        rawHandler.LSHandlerRoleViewer.trim()) ||
      undefined
    if (!role) continue

    const contentType =
      typeof rawHandler.LSHandlerContentType === 'string'
        ? rawHandler.LSHandlerContentType.trim().toLowerCase()
        : ''
    if (contentType === 'com.apple.terminal.shell-script') {
      return role
    }

    const tag =
      typeof rawHandler.LSHandlerContentTag === 'string'
        ? rawHandler.LSHandlerContentTag.trim().toLowerCase()
        : ''
    const tagClass =
      typeof rawHandler.LSHandlerContentTagClass === 'string'
        ? rawHandler.LSHandlerContentTagClass.trim().toLowerCase()
        : ''
    if (tag === 'command' && tagClass === 'public.filename-extension') {
      commandFallback ??= role
    }
  }
  return commandFallback
}

function parseXdgTerminalsList(
  content: string,
): KnownTerminalAppId | undefined {
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const matched = findLinuxTerminalByDesktopId(line)
    if (matched) return matched.id
  }
  return undefined
}

/** Detects installed allowlisted terminals and resolves the active default terminal. */
export async function detectTerminalApps(
  configuredApp: TerminalAppId = 'auto',
  options: TerminalDetectEnv = {},
): Promise<TerminalDetectionResult> {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const pathExists = options.pathExists ?? existsSync
  const readText = options.readTextFile ?? defaultReadTextFile
  const findExe =
    options.findExecutableOnPath ??
    ((bin: string) => defaultFindExecutableOnPath(bin, env))

  if (platform === 'darwin') {
    const appDirs = options.macAppDirs ?? [
      '/Applications',
      join(home, 'Applications'),
      '/System/Applications/Utilities',
    ]
    const installedApps: DetectedTerminalApp[] = []
    const installedById = new Map<KnownTerminalAppId, DetectedTerminalApp>()

    for (const spec of MAC_TERMINAL_SPECS) {
      const appPath = resolveMacAppPath(spec, appDirs, pathExists)
      if (!appPath) continue
      const app: DetectedTerminalApp = {
        id: spec.id,
        name: spec.name,
        bundleId: spec.bundleId,
        path: appPath,
        installed: true,
      }
      installedApps.push(app)
      installedById.set(spec.id, app)
    }

    const fallbackApp: DetectedTerminalApp = installedById.get('terminal') ?? {
      id: MAC_FALLBACK_TERMINAL.id,
      name: MAC_FALLBACK_TERMINAL.name,
      bundleId: MAC_FALLBACK_TERMINAL.bundleId,
      installed: false,
    }

    let detectedDefaultApp: DetectedTerminalApp | undefined
    let detectedSource: Exclude<TerminalDetectionSource, 'preference'> =
      'fallback'

    // 1. LaunchServices `LSHandlers` (`com.apple.terminal.shell-script` / `.command`).
    const lsPlistPath = join(
      home,
      'Library',
      'Preferences',
      'com.apple.LaunchServices',
      'com.apple.launchservices.secure.plist',
    )
    const readPlist = options.readPlistFile ?? readMacPlistFile
    if (pathExists(lsPlistPath) || options.readPlistFile) {
      const lsPlist = await readPlist(lsPlistPath)
      const lsBundleId = extractLaunchServicesTerminalBundleId(lsPlist)
      const lsSpec = findMacTerminalByBundleId(lsBundleId)
      const installedLs = lsSpec ? installedById.get(lsSpec.id) : undefined
      if (installedLs) {
        detectedDefaultApp = installedLs
        detectedSource = 'launchservices'
      }
    }

    // 2. `$TERM_PROGRAM`
    if (!detectedDefaultApp) {
      const envSpec = findMacTerminalByTermProgram(env.TERM_PROGRAM)
      const installedEnv = envSpec ? installedById.get(envSpec.id) : undefined
      if (installedEnv) {
        detectedDefaultApp = installedEnv
        detectedSource = 'env'
      }
    }

    // 3. `Terminal.app` fallback
    if (!detectedDefaultApp) {
      detectedDefaultApp = fallbackApp
      detectedSource = 'fallback'
    }

    // Explicit user preference wins when installed.
    if (configuredApp !== 'auto') {
      const preferred = installedById.get(configuredApp)
      if (preferred) {
        return {
          installedApps,
          detectedDefaultApp,
          detectedSource,
          resolvedApp: preferred,
          resolutionSource: 'preference',
        }
      }
    }

    return {
      installedApps,
      detectedDefaultApp,
      detectedSource,
      resolvedApp: detectedDefaultApp,
      resolutionSource: detectedSource,
    }
  }

  // Linux (and other POSIX fallbacks)
  const installedApps: DetectedTerminalApp[] = []
  const installedById = new Map<KnownTerminalAppId, DetectedTerminalApp>()

  for (const spec of LINUX_TERMINAL_SPECS) {
    const exePath = findExe(spec.bin)
    if (!exePath) continue
    const app: DetectedTerminalApp = {
      id: spec.id,
      name: spec.name,
      path: exePath,
      installed: true,
    }
    installedApps.push(app)
    installedById.set(spec.id, app)
  }

  let detectedDefaultApp: DetectedTerminalApp | undefined
  let detectedSource: Exclude<TerminalDetectionSource, 'preference'> =
    'fallback'

  // 1. `$TERMINAL`
  const envSpec = findLinuxTerminalByCommand(env.TERMINAL)
  if (envSpec && installedById.has(envSpec.id)) {
    detectedDefaultApp = installedById.get(envSpec.id)
    detectedSource = 'env'
  }

  // 2. `xdg-terminal-exec` list (`$XDG_CONFIG_HOME/xdg-terminals.list` / `~/.config/xdg-terminals.list`)
  if (!detectedDefaultApp) {
    const xdgConfigHome = env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
    const listCandidates = [
      join(xdgConfigHome, 'xdg-terminals.list'),
      '/etc/xdg/xdg-terminals.list',
    ]
    for (const listPath of listCandidates) {
      const content = readText(listPath)
      if (content === null) continue
      const xdgId = parseXdgTerminalsList(content)
      if (xdgId && installedById.has(xdgId)) {
        detectedDefaultApp = installedById.get(xdgId)
        detectedSource = 'xdg'
        break
      }
    }
  }

  // 3. First installed allowlisted terminal, else xterm descriptor.
  if (!detectedDefaultApp) {
    detectedDefaultApp = installedApps[0] ?? {
      id: LINUX_FALLBACK_TERMINAL.id,
      name: LINUX_FALLBACK_TERMINAL.name,
      installed: false,
    }
    detectedSource = 'fallback'
  }

  if (configuredApp !== 'auto') {
    const preferred = installedById.get(configuredApp)
    if (preferred) {
      return {
        installedApps,
        detectedDefaultApp,
        detectedSource,
        resolvedApp: preferred,
        resolutionSource: 'preference',
      }
    }
  }

  return {
    installedApps,
    detectedDefaultApp,
    detectedSource,
    resolvedApp: detectedDefaultApp,
    resolutionSource: detectedSource,
  }
}

const NERD_FONT_FILENAME_PATTERNS: readonly [RegExp, string][] = [
  [/symbols[\s_-]*nerd[\s_-]*font[\s_-]*mono/i, 'Symbols Nerd Font Mono'],
  [/symbols[\s_-]*nerd[\s_-]*font/i, 'Symbols Nerd Font'],
  [
    /jetbrains[\s_-]*mono[\s_-]*nerd[\s_-]*font[\s_-]*mono/i,
    'JetBrainsMono Nerd Font Mono',
  ],
  [
    /jetbrains[\s_-]*mono[\s_-]*nerd[\s_-]*font|jetbrainsmononf/i,
    'JetBrainsMono Nerd Font',
  ],
  [/meslo[\s_-]*lgs[\s_-]*nf/i, 'MesloLGS NF'],
  [/hack[\s_-]*nerd[\s_-]*font/i, 'Hack Nerd Font Mono'],
  [/fira[\s_-]*code[\s_-]*nerd[\s_-]*font/i, 'FiraCode Nerd Font Mono'],
  [
    /caskaydia[\s_-]*cove[\s_-]*nerd[\s_-]*font/i,
    'CaskaydiaCove Nerd Font Mono',
  ],
  [/maple[\s_-]*mono[\s_-]*nf/i, 'Maple Mono NF'],
]

/** Statically checks standard font folders for an installed Nerd Font fallback family. */
export function detectInstalledNerdFont(
  options: Pick<
    TerminalDetectEnv,
    'platform' | 'home' | 'fontDirs' | 'readDirNames'
  > & { extraFontDirs?: readonly string[] } = {},
): string | undefined {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const readDirNames = options.readDirNames ?? defaultReadDirNames

  const dirs = options.fontDirs ?? [
    ...(platform === 'darwin'
      ? [
          join(home, 'Library', 'Fonts'),
          '/Library/Fonts',
          '/System/Library/Fonts/Supplemental',
        ]
      : [
          join(home, '.local', 'share', 'fonts'),
          '/usr/local/share/fonts',
          '/usr/share/fonts',
        ]),
    ...(options.extraFontDirs ?? []),
  ]

  const allFiles: string[] = []
  for (const dir of dirs) {
    for (const entry of readDirNames(dir)) {
      if (/\.(?:ttf|otf|ttc|woff2?)$/i.test(entry)) {
        allFiles.push(entry)
      }
    }
  }

  for (const [pattern, family] of NERD_FONT_FILENAME_PATTERNS) {
    if (allFiles.some((filename) => pattern.test(filename))) {
      return family
    }
  }
  return undefined
}
