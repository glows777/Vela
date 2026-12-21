/**
 * Orchestrator for default terminal detection, static read-only profile parsing,
 * and strict external terminal folder launch planning.
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type {
  DetectedTerminalApp,
  InheritedTerminalProfile,
  KnownTerminalAppId,
  TerminalAppearanceMode,
  TerminalAppId,
  TerminalBundledFontFace,
  TerminalProfileSnapshot,
} from '../../shared/terminal-profile.ts'
import { isKnownTerminalAppId } from '../../shared/terminal-profile.ts'
import { loadPreferences } from '../preferences.ts'
import {
  detectInstalledNerdFont,
  detectTerminalApps,
  type TerminalDetectEnv,
} from './detect.ts'
import { loadAppBundledFonts } from './fonts.ts'
import { parseKakuConfig, parseWezTermConfig } from './parsers-lua.ts'
import { parseITerm2Plist, parseTerminalAppPlist } from './parsers-macos.ts'
import {
  parseAlacrittyConfig,
  parseGhosttyConfig,
  parseKittyConfig,
} from './parsers-text.ts'
import {
  decodeMacPlistBuffer,
  type PlistBufferDecoder,
  readMacPlistFile,
} from './plist.ts'
import {
  findLinuxTerminalById,
  findMacTerminalById,
  LINUX_TERMINAL_SPECS,
  MAC_FALLBACK_TERMINAL,
} from './registry.ts'

export type ResolveTerminalProfileOptions = TerminalDetectEnv & {
  configuredApp?: TerminalAppId
  appearanceMode?: TerminalAppearanceMode
  decodePlistBuffer?: PlistBufferDecoder
}

export type ExternalTerminalLaunchCandidate = {
  command: string
  args: readonly string[]
  detached?: boolean
}

function defaultReadText(filePath: string): string | null {
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

async function parseProfileForApp(
  app: DetectedTerminalApp,
  options: ResolveTerminalProfileOptions,
): Promise<InheritedTerminalProfile | null> {
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const xdgConfigHome = env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
  const readText = options.readTextFile ?? defaultReadText
  const pathExists = options.pathExists ?? existsSync
  const readPlist = options.readPlistFile ?? readMacPlistFile
  const decodeArchive = options.decodePlistBuffer ?? decodeMacPlistBuffer

  switch (app.id) {
    case 'kaku': {
      const userCandidates = [
        ...(env.KAKU_CONFIG_FILE?.trim() ? [env.KAKU_CONFIG_FILE.trim()] : []),
        join(xdgConfigHome, 'kaku', 'kaku.lua'),
      ]
      let userConfig: { path: string; content: string } | undefined
      for (const candidate of userCandidates) {
        const content = readText(candidate)
        if (content !== null) {
          userConfig = { path: candidate, content }
          break
        }
      }
      let bundledConfig: { path: string; content: string } | undefined
      if (app.path) {
        const bundledPath = join(app.path, 'Contents', 'Resources', 'kaku.lua')
        const content = readText(bundledPath)
        if (content !== null) {
          bundledConfig = { path: bundledPath, content }
        }
      }
      return parseKakuConfig({ userConfig, bundledConfig })
    }

    case 'wezterm': {
      const candidates = [
        ...(env.WEZTERM_CONFIG_FILE?.trim()
          ? [env.WEZTERM_CONFIG_FILE.trim()]
          : []),
        join(xdgConfigHome, 'wezterm', 'wezterm.lua'),
        join(home, '.wezterm.lua'),
      ]
      for (const candidate of candidates) {
        const content = readText(candidate)
        if (content !== null) {
          return parseWezTermConfig({ path: candidate, content })
        }
      }
      return null
    }

    case 'ghostty': {
      const candidates = [
        join(xdgConfigHome, 'ghostty', 'config'),
        ...(platform === 'darwin'
          ? [
              join(
                home,
                'Library',
                'Application Support',
                'com.mitchellh.ghostty',
                'config',
              ),
            ]
          : []),
      ]
      const files: { path: string; content: string }[] = []
      for (const candidate of candidates) {
        const content = readText(candidate)
        if (content !== null) files.push({ path: candidate, content })
      }
      if (files.length === 0) return null
      const themeDirs = [
        join(xdgConfigHome, 'ghostty', 'themes'),
        ...(platform === 'darwin'
          ? [
              join(
                home,
                'Library',
                'Application Support',
                'com.mitchellh.ghostty',
                'themes',
              ),
              ...(app.path
                ? [join(app.path, 'Contents', 'Resources', 'ghostty', 'themes')]
                : []),
            ]
          : ['/usr/share/ghostty/themes', '/usr/local/share/ghostty/themes']),
      ]
      return parseGhosttyConfig({ files, themeDirs, readText })
    }

    case 'iterm2': {
      const plistPath = join(
        home,
        'Library',
        'Preferences',
        'com.googlecode.iterm2.plist',
      )
      if (!pathExists(plistPath) && !options.readPlistFile) return null
      const plist = await readPlist(plistPath)
      return parseITerm2Plist(plist, plistPath)
    }

    case 'terminal': {
      const plistPath = join(
        home,
        'Library',
        'Preferences',
        'com.apple.Terminal.plist',
      )
      if (!pathExists(plistPath) && !options.readPlistFile) return null
      const plist = await readPlist(plistPath)
      return parseTerminalAppPlist(plist, plistPath, decodeArchive)
    }

    case 'kitty': {
      const configPath = join(xdgConfigHome, 'kitty', 'kitty.conf')
      const content = readText(configPath)
      if (content === null) return null
      return parseKittyConfig({
        path: configPath,
        content,
        configDir: dirname(configPath),
        readText,
      })
    }

    case 'alacritty': {
      const candidates = [
        join(xdgConfigHome, 'alacritty', 'alacritty.toml'),
        join(home, '.alacritty.toml'),
      ]
      for (const candidate of candidates) {
        const content = readText(candidate)
        if (content !== null) {
          return parseAlacrittyConfig({ path: candidate, content })
        }
      }
      return null
    }

    case 'warp':
    case 'gnome-terminal':
    case 'konsole':
    case 'xterm':
      // Graceful fallback: no static profile parser required.
      return null
  }
}

/** Resolves the complete `TerminalProfileSnapshot` without mutating host state. */
export async function resolveTerminalProfileSnapshot(
  options: ResolveTerminalProfileOptions = {},
): Promise<TerminalProfileSnapshot> {
  const configuredApp: TerminalAppId = options.configuredApp ?? 'auto'
  const appearanceMode: TerminalAppearanceMode =
    options.appearanceMode ?? 'system'

  const detected = await detectTerminalApps(configuredApp, options)
  const rawProfile = await parseProfileForApp(detected.resolvedApp, options)

  const extraFontDirs = detected.resolvedApp.path?.endsWith('.app')
    ? [join(detected.resolvedApp.path, 'Contents', 'Resources', 'fonts')]
    : []
  const nerdFontFamily = detectInstalledNerdFont({
    platform: options.platform,
    home: options.home,
    fontDirs: options.fontDirs,
    readDirNames: options.readDirNames,
    extraFontDirs,
  })

  const profile: InheritedTerminalProfile | null = rawProfile
    ? {
        ...rawProfile,
        ...(nerdFontFamily ? { nerdFontFamily } : {}),
      }
    : null

  return {
    configuredApp,
    appearanceMode,
    detectedDefaultApp: detected.detectedDefaultApp,
    resolvedApp: detected.resolvedApp,
    resolutionSource: detected.resolutionSource,
    installedApps: detected.installedApps,
    profile,
  }
}

/** Reads saved desktop preferences and resolves the current `TerminalProfileSnapshot`. */
export function resolveTerminalProfileForUserData(
  userDataDir: string,
  options: Omit<
    ResolveTerminalProfileOptions,
    'configuredApp' | 'appearanceMode'
  > = {},
): Promise<TerminalProfileSnapshot> {
  const prefs = loadPreferences(userDataDir)
  return resolveTerminalProfileSnapshot({
    ...options,
    configuredApp: prefs.defaultTerminal ?? 'auto',
    appearanceMode: prefs.terminalAppearance ?? 'system',
  })
}

/**
 * Loads matching bundled font faces from an allowlisted installed terminal `.app` bundle.
 * Rejects non-allowlisted IDs and never accepts arbitrary filesystem paths.
 */
export async function resolveTerminalBundledFonts(
  appId: KnownTerminalAppId,
  options: Omit<
    ResolveTerminalProfileOptions,
    'configuredApp' | 'appearanceMode'
  > = {},
): Promise<TerminalBundledFontFace[]> {
  if (!isKnownTerminalAppId(appId)) {
    throw new Error('Unsupported terminal application id')
  }
  const detected = await detectTerminalApps(appId, options)
  const app = detected.installedApps.find((entry) => entry.id === appId)
  if (!app?.installed || !app.path) return []

  const rawProfile = await parseProfileForApp(app, options)
  const extraFontDirs = app.path.endsWith('.app')
    ? [join(app.path, 'Contents', 'Resources', 'fonts')]
    : []
  const nerdFontFamily = detectInstalledNerdFont({
    platform: options.platform,
    home: options.home,
    fontDirs: options.fontDirs,
    readDirNames: options.readDirNames,
    extraFontDirs,
  })

  return loadAppBundledFonts({
    app,
    requestedFamilies: rawProfile?.fontFamilies,
    nerdFontFamily,
  })
}

/**
 * Resolves ordered strict `argv` launch candidates for opening `dirPath` in the user's
 * configured or system-default terminal emulator (`shell: false`).
 */
export async function resolveExternalTerminalCandidates(
  dirPath: string,
  options: ResolveTerminalProfileOptions = {},
): Promise<ExternalTerminalLaunchCandidate[]> {
  const platform = options.platform ?? process.platform
  const configuredApp: TerminalAppId = options.configuredApp ?? 'auto'
  const detected = await detectTerminalApps(configuredApp, options)

  if (platform === 'darwin') {
    const primarySpec = findMacTerminalById(detected.resolvedApp.id)
    const primaryBundleId =
      detected.resolvedApp.bundleId ?? primarySpec?.bundleId
    const candidates: ExternalTerminalLaunchCandidate[] = []
    if (primaryBundleId) {
      candidates.push({
        command: '/usr/bin/open',
        args: ['-b', primaryBundleId, dirPath],
      })
    }
    if (primaryBundleId !== MAC_FALLBACK_TERMINAL.bundleId) {
      candidates.push({
        command: '/usr/bin/open',
        args: ['-b', MAC_FALLBACK_TERMINAL.bundleId, dirPath],
      })
    }
    return candidates
  }

  if (platform === 'linux') {
    const seenBins = new Set<string>()
    const candidates: ExternalTerminalLaunchCandidate[] = []
    const pushSpec = (bin: string, args: readonly string[]) => {
      if (seenBins.has(bin)) return
      seenBins.add(bin)
      candidates.push({ command: bin, args, detached: true })
    }

    const preferredSpec = findLinuxTerminalById(detected.resolvedApp.id)
    if (
      detected.resolutionSource === 'preference' ||
      detected.resolutionSource === 'env'
    ) {
      if (preferredSpec) {
        pushSpec(preferredSpec.bin, preferredSpec.openArgs(dirPath))
      }
      pushSpec('xdg-terminal-exec', [])
    } else if (detected.resolutionSource === 'xdg') {
      if (preferredSpec) {
        pushSpec(preferredSpec.bin, preferredSpec.openArgs(dirPath))
      }
      pushSpec('xdg-terminal-exec', [])
    } else {
      pushSpec('xdg-terminal-exec', [])
      pushSpec('x-terminal-emulator', [])
      if (preferredSpec) {
        pushSpec(preferredSpec.bin, preferredSpec.openArgs(dirPath))
      }
    }
    pushSpec('x-terminal-emulator', [])
    for (const spec of LINUX_TERMINAL_SPECS) {
      pushSpec(spec.bin, spec.openArgs(dirPath))
    }
    return candidates
  }

  return []
}
