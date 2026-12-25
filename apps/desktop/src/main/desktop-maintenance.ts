import { execFile, spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { RuntimeSettingsState, VelaRuntime } from '@glows777/vela'
import {
  type AppInfo,
  type ComposerAttachment,
  type Connection,
  type DatabaseStorageInfo,
  DEFAULT_TERMINAL_WIDTH_MODE,
  type DesktopPreferences,
  type ExternalAppTarget,
  isKnownTerminalAppId,
  type KnownTerminalAppId,
  type Project,
  type Request,
  type SettingsState,
  type TerminalAppId,
  type TerminalBundledFontFace,
  type TerminalProfileSnapshot,
} from '../shared/bridge.ts'
import type { EngineId } from '../shared/engine.ts'
import { resolveLocale } from '../shared/i18n/locales.ts'
import {
  resolveGlobalDefaultDriver,
  validateDefaultDriver,
} from './engine-selection.ts'
import { loadPreferences, savePreferences } from './preferences.ts'
import {
  type ResolveTerminalProfileOptions,
  resolveExternalTerminalCandidates,
  resolveTerminalBundledFonts,
  resolveTerminalProfileForUserData,
} from './terminal-profile/index.ts'

export type ExternalAppRunner = (
  command: string,
  args: readonly string[],
  options?: { cwd?: string; detached?: boolean },
) => Promise<void>

const OPEN_TIMEOUT_MS = 5_000
const MAC_OPEN_BIN = '/usr/bin/open'

const MAC_EDITOR_BY_CLI: Readonly<Record<string, string>> = {
  cursor: 'Cursor',
  code: 'Visual Studio Code',
  'code-insiders': 'Visual Studio Code - Insiders',
  zed: 'Zed',
  windsurf: 'Windsurf',
  subl: 'Sublime Text',
  codium: 'VSCodium',
  webstorm: 'WebStorm',
  idea: 'IntelliJ IDEA',
  fleet: 'Fleet',
  nova: 'Nova',
  bbedit: 'BBEdit',
  mate: 'TextMate',
}

const DEFAULT_MAC_EDITORS = [
  'Cursor',
  'Visual Studio Code',
  'Zed',
  'Windsurf',
  'Sublime Text',
  'VSCodium',
] as const

const LINUX_EDITORS = [
  'cursor',
  'code',
  'code-insiders',
  'zed',
  'windsurf',
  'codium',
  'subl',
] as const

const defaultRunner: ExternalAppRunner = (command, args, options) => {
  if (options?.detached) {
    return new Promise<void>((resolve, reject) => {
      const child = spawn(command, [...args], {
        cwd: options.cwd,
        shell: false,
        detached: true,
        stdio: 'ignore',
      })
      child.once('error', reject)
      child.once('spawn', () => {
        child.unref()
        resolve()
      })
    })
  }
  return new Promise<void>((resolve, reject) => {
    execFile(
      command,
      [...args],
      { cwd: options?.cwd, shell: false, timeout: OPEN_TIMEOUT_MS },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve()
          return
        }
        const detail = stderr.trim()
        reject(detail ? new Error(detail) : error)
      },
    )
  })
}

function preferredEditorCli(
  env: Record<string, string | undefined>,
): string | undefined {
  for (const key of ['VISUAL', 'EDITOR'] as const) {
    const raw = env[key]?.trim()
    if (!raw) continue
    const token = raw.split(/\s+/)[0]
    if (!token) continue
    const name = basename(token).toLowerCase()
    if (name) return name
  }
  return undefined
}

/** Measures `<agentDir>/vela.db` and its active SQLite WAL/SHM sidecars asynchronously. */
export async function readDatabaseSize(
  agentDir: string,
): Promise<DatabaseStorageInfo> {
  const dbPath = join(agentDir, 'vela.db')
  const parts = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]
  const stats = await Promise.all(
    parts.map((file) =>
      stat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      }),
    ),
  )
  const main = stats[0]
  if (!main?.isFile()) {
    return { path: dbPath, bytes: 0, includesWal: false, exists: false }
  }
  let walBytes = 0
  for (const sidecar of stats.slice(1)) {
    if (sidecar?.isFile()) walBytes += sidecar.size
  }
  return {
    path: dbPath,
    bytes: main.size + walBytes,
    includesWal: walBytes > 0,
    exists: true,
  }
}

/** Launches a validated local directory in a terminal or allowlisted GUI editor using argv arrays only. */
export async function openFolderInExternalApp(
  dirPath: string,
  target: ExternalAppTarget,
  options?: {
    platform?: NodeJS.Platform
    env?: Record<string, string | undefined>
    run?: ExternalAppRunner
    defaultTerminal?: TerminalAppId
    terminalOptions?: Omit<ResolveTerminalProfileOptions, 'configuredApp'>
  },
): Promise<void> {
  if (target !== 'editor' && target !== 'terminal') {
    throw new Error('Unsupported application target')
  }
  if (
    typeof dirPath !== 'string' ||
    !dirPath ||
    dirPath.includes('\0') ||
    !isAbsolute(dirPath)
  ) {
    throw new Error('Folder path must be an absolute path')
  }
  const platform = options?.platform ?? process.platform
  const env = options?.env ?? process.env
  const run = options?.run ?? defaultRunner

  if (platform === 'darwin') {
    if (target === 'terminal') {
      const candidates = await resolveExternalTerminalCandidates(dirPath, {
        ...options?.terminalOptions,
        platform,
        env,
        configuredApp: options?.defaultTerminal ?? 'auto',
      })
      let lastError: unknown
      for (const candidate of candidates) {
        try {
          await run(candidate.command, candidate.args)
          return
        } catch (error) {
          lastError = error
        }
      }
      throw lastError instanceof Error
        ? lastError
        : new Error('Unable to open folder in terminal')
    }
    const preferredCli = preferredEditorCli(env)
    const preferredApp = preferredCli
      ? MAC_EDITOR_BY_CLI[preferredCli]
      : undefined
    const candidates = [
      ...(preferredApp ? [preferredApp] : []),
      ...DEFAULT_MAC_EDITORS.filter((appName) => appName !== preferredApp),
    ]
    for (const appName of candidates) {
      const installed = await run(MAC_OPEN_BIN, ['-Ra', appName]).then(
        () => true,
        () => false,
      )
      if (!installed) continue
      await run(MAC_OPEN_BIN, ['-a', appName, dirPath])
      return
    }
    throw new Error(
      'No supported code editor was found. Install VS Code, Cursor, Zed, or Sublime Text.',
    )
  }

  if (platform === 'linux') {
    if (target === 'terminal') {
      const candidates = await resolveExternalTerminalCandidates(dirPath, {
        ...options?.terminalOptions,
        platform,
        env,
        configuredApp: options?.defaultTerminal ?? 'auto',
      })
      for (const candidate of candidates) {
        try {
          await run(candidate.command, candidate.args, {
            cwd: dirPath,
            detached: candidate.detached ?? true,
          })
          return
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
      }
      throw new Error('No supported terminal emulator was found on PATH.')
    }
    const preferredCli = preferredEditorCli(env)
    const candidates = [
      ...(preferredCli &&
      (LINUX_EDITORS as readonly string[]).includes(preferredCli)
        ? [preferredCli]
        : []),
      ...LINUX_EDITORS.filter((cmd) => cmd !== preferredCli),
    ]
    for (const cmd of candidates) {
      try {
        await run(cmd, [dirPath], { detached: true })
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }
    throw new Error(
      'No supported code editor was found on PATH. Install VS Code, Cursor, Zed, or Sublime Text.',
    )
  }

  throw new Error(
    `Opening a folder in ${target} is not supported on this platform.`,
  )
}

/** Merges saved desktop-only preferences explicitly into runtime settings state. */
export function applyDesktopPreferences(
  state: RuntimeSettingsState,
  userDataDir: string,
  appInfo: AppInfo,
  systemLanguages: readonly string[],
): SettingsState {
  const prefs = loadPreferences(userDataDir)
  const locale = prefs.locale ?? 'system'
  const resolvedLocale = resolveLocale(locale, systemLanguages)
  return {
    ...state,
    locale,
    resolvedLocale,
    ...(prefs.defaultDriver ? { defaultDriver: prefs.defaultDriver } : {}),
    defaultTerminal: prefs.defaultTerminal ?? 'auto',
    terminalAppearance: prefs.terminalAppearance ?? 'system',
    ...(typeof prefs.terminalFontSize === 'number'
      ? { terminalFontSize: prefs.terminalFontSize }
      : {}),
    terminalWidthMode: prefs.terminalWidthMode ?? DEFAULT_TERMINAL_WIDTH_MODE,
    notificationsMuted: prefs.notificationsMuted === true,
    notificationStyle: prefs.notificationStyle ?? 'hud',
    stopDaemonOnQuit: prefs.stopDaemonOnQuit,
    theme: prefs.theme,
    ...(prefs.themePreset ? { themePreset: prefs.themePreset } : {}),
    ...(prefs.themeAccent ? { themeAccent: prefs.themeAccent } : {}),
    ...(prefs.themeSurfaceTint === false ? { themeSurfaceTint: false } : {}),
    chatTextSize: prefs.chatTextSize,
    reducedMotion: prefs.reducedMotion === true,
    sidebarCollapsed: prefs.sidebarCollapsed === true,
    pinnedWorkspaces: prefs.pinnedWorkspaces ?? [],
    workspacePreferences: prefs.workspacePreferences ?? {},
    homeDir: process.env.VELA_DESKTOP_HOME || homedir(),
    appInfo,
  }
}

export async function saveValidatedPreferences(
  rt: VelaRuntime,
  userDataDir: string,
  input: Partial<DesktopPreferences>,
): Promise<DesktopPreferences> {
  if (input.defaultDriver !== undefined) {
    await validateDefaultDriver(rt, input.defaultDriver)
  }
  return savePreferences(input, userDataDir)
}

export async function resolveSubmitDefaultDriver(
  rt: VelaRuntime,
  userDataDir: string,
  request: Extract<Request, { method: 'submit' }>,
): Promise<EngineId | undefined> {
  if (
    request.channel !== 'local' ||
    'chatId' in request.message ||
    request.message.sessionId ||
    request.message.projectId ||
    request.message.driver
  ) {
    return undefined
  }
  return resolveGlobalDefaultDriver(rt, userDataDir)
}

export async function readConnectionState(
  rt: VelaRuntime,
  channel: string,
  disconnected: boolean,
): Promise<Connection> {
  if (channel === 'local') {
    return disconnected
      ? {
          connected: false,
          error: 'Background service disconnected. Reconnecting…',
        }
      : { connected: true }
  }
  if (channel === 'lark') {
    const statuses = await rt.channels.list().catch(() => [])
    const larkStatus = statuses.find((s) => s.name === 'lark')
    const state = await rt.settings.get().catch(() => undefined)
    const enabled = state ? state.lark.enabled : larkStatus?.enabled !== false
    if (!enabled) return { connected: false }
    const error = state?.lark.startupError ?? larkStatus?.error
    return {
      connected: larkStatus?.connected ?? false,
      ...(error ? { error } : {}),
    }
  }
  throw new Error(`Unknown channel: ${channel}`)
}

/** Resolves an existing path via `realpathSync`, or canonicalizes its deepest existing ancestor. */
export function canonicalizeExistingOrResolve(rawPath: string): string {
  const abs = resolve(rawPath)
  if (existsSync(abs)) {
    try {
      return realpathSync(abs)
    } catch {
      return abs
    }
  }
  const tail: string[] = []
  let cur = abs
  while (true) {
    const parent = dirname(cur)
    if (parent === cur) return abs
    tail.unshift(basename(cur))
    cur = parent
    if (existsSync(cur)) {
      try {
        return resolve(realpathSync(cur), ...tail)
      } catch {
        return abs
      }
    }
  }
}

/** Returns true when `targetPath` is inside a non-root allowed directory after canonicalization. */
export function isAllowedRevealPath(
  targetPath: string,
  allowedRoots: readonly string[],
): boolean {
  const trimmed = targetPath.trim()
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) return false
  const resolvedTarget = canonicalizeExistingOrResolve(trimmed)
  if (resolvedTarget === '/') return false
  for (const rawRoot of allowedRoots) {
    const rootTrimmed = rawRoot.trim()
    if (
      !rootTrimmed ||
      rootTrimmed.includes('\0') ||
      !isAbsolute(rootTrimmed)
    ) {
      continue
    }
    const resolvedRoot = canonicalizeExistingOrResolve(rootTrimmed)
    if (resolvedRoot === '/') continue
    if (
      resolvedTarget === resolvedRoot ||
      resolvedTarget.startsWith(`${resolvedRoot}${sep}`)
    ) {
      return true
    }
  }
  return false
}

/** Partitions extra open-folder roots so bare `$HOME` matches only exact `$HOME`, never descendants. */
export function partitionExtraOpenFolderRoots(
  roots: readonly string[] | undefined,
): { prefixRoots: string[]; exactOnlyRoots: string[] } {
  if (!roots || roots.length === 0) {
    return { prefixRoots: [], exactOnlyRoots: [] }
  }
  const home = canonicalizeExistingOrResolve(
    process.env.VELA_DESKTOP_HOME || homedir(),
  )
  const prefixRoots: string[] = []
  const exactOnlyRoots: string[] = []
  for (const raw of roots) {
    const trimmed = typeof raw === 'string' ? raw.trim() : ''
    if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) continue
    const canonical = canonicalizeExistingOrResolve(trimmed)
    if (canonical === '/') continue
    if (canonical === home) exactOnlyRoots.push(canonical)
    else prefixRoots.push(canonical)
  }
  return { prefixRoots, exactOnlyRoots }
}

function isAllowedExactRoot(
  targetPath: string,
  exactOnlyRoots: readonly string[] | undefined,
): boolean {
  if (!exactOnlyRoots || exactOnlyRoots.length === 0) return false
  const resolvedTarget = canonicalizeExistingOrResolve(targetPath)
  if (resolvedTarget === '/') return false
  return exactOnlyRoots.some((root) => {
    const trimmed = root.trim()
    if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) return false
    const resolvedRoot = canonicalizeExistingOrResolve(trimmed)
    return resolvedRoot !== '/' && resolvedTarget === resolvedRoot
  })
}

/** Validates that `targetPath` resolves to an existing directory inside `allowedRoots`. */
export async function validateAllowedExistingDirectory(
  targetPath: unknown,
  allowedRoots: readonly string[],
  outsideError: string,
  exactOnlyRoots?: readonly string[],
): Promise<string> {
  const trimmed = typeof targetPath === 'string' ? targetPath.trim() : ''
  if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
    throw new Error(
      'Only absolute local project or workspace folders can be opened',
    )
  }
  if (
    !isAllowedRevealPath(trimmed, allowedRoots) &&
    !isAllowedExactRoot(trimmed, exactOnlyRoots)
  ) {
    throw new Error(outsideError)
  }
  let canonical: string
  let info: Awaited<ReturnType<typeof stat>>
  try {
    canonical = await realpath(trimmed)
    info = await stat(canonical)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error('Folder does not exist on this computer')
    }
    throw error
  }
  if (!info.isDirectory()) {
    throw new Error(
      'Only existing local project or workspace folders can be opened',
    )
  }
  if (
    !isAllowedRevealPath(canonical, allowedRoots) &&
    !isAllowedExactRoot(canonical, exactOnlyRoots)
  ) {
    throw new Error(outsideError)
  }
  return canonical
}

/** Extracts local-environment project root directories from a desktop project listing. */
export function localProjectRootsFrom(projects: readonly Project[]): string[] {
  const roots: string[] = []
  for (const project of projects) {
    if (project.channel !== 'local') continue
    if (project.location && project.location.environment !== 'local') continue
    const cwd = project.location?.cwd ?? project.cwd
    if (cwd) roots.push(cwd)
  }
  return roots
}

/** Returns true when a `updateProject` request archives a project or moves it off `local`. */
export function invalidatesLocalProjectCache(request: Request): boolean {
  if (request.method !== 'updateProject') return false
  if (request.patch.archived === true) return true
  if (request.patch.defaultEnvironment === undefined) return false
  return (request.patch.defaultEnvironment?.trim() || 'local') !== 'local'
}

/** Handles daemon-free local requests and strictly scoped offline fallbacks before reconnect gating. */
export async function tryHandleLocalRequest(
  request: Request,
  deps: {
    disconnected: boolean
    agentDir: string
    userDataDir: string
    appInfo: AppInfo
    getSystemLanguages?: () => readonly string[]
    lastRuntimeSettings: RuntimeSettingsState | undefined
    cachedLocalProjectRoots: readonly string[]
    extraOpenFolderRoots?: readonly string[]
    copyText: (text: string) => void
    saveCsvFile?: (
      csv: string,
      suggestedName: string,
    ) => Promise<{ saved: boolean; path?: string }>
    openExternalUrl: (url: string) => Promise<void>
    chooseFolder: () => Promise<string | undefined>
    chooseFiles: () => Promise<ComposerAttachment[]>
    readClipboardFiles?: () => Promise<ComposerAttachment[]>
    revealFile: (resolvedPath: string) => void
    openFolder?: (dirPath: string, target: ExternalAppTarget) => Promise<void>
    getTerminalProfile?: () => Promise<TerminalProfileSnapshot>
    getTerminalBundledFonts?: (
      appId: KnownTerminalAppId,
    ) => Promise<TerminalBundledFontFace[]>
    onPreferencesSaved: (saved: DesktopPreferences) => void
    onActiveSessionsChanged?: (sessionIds: readonly string[]) => void
  },
): Promise<{ handled: true; value: unknown } | { handled: false }> {
  switch (request.method) {
    case 'setActiveSessions': {
      const next = Array.isArray(request.sessionIds)
        ? [
            ...new Set(
              request.sessionIds
                .filter((id): id is string => typeof id === 'string')
                .map((id) => id.trim())
                .filter(Boolean),
            ),
          ]
        : []
      deps.onActiveSessionsChanged?.(next)
      return { handled: true, value: undefined }
    }
    case 'copyMessageCode':
      if (typeof request.text !== 'string') {
        throw new Error('Code to copy must be text')
      }
      deps.copyText(request.text)
      return { handled: true, value: undefined }
    case 'saveMessageTableCsv': {
      const input = request.input
      if (
        !input ||
        typeof input !== 'object' ||
        typeof input.csv !== 'string'
      ) {
        throw new TypeError('Table CSV export requires a string csv payload')
      }
      if (input.csv.length === 0) {
        throw new RangeError('Table CSV export payload must not be empty')
      }
      if (Buffer.byteLength(input.csv, 'utf8') > 8 * 1024 * 1024) {
        throw new RangeError('Table CSV export exceeds the 8 MiB limit')
      }
      const rawName =
        typeof input.suggestedName === 'string' ? input.suggestedName : ''
      const base = rawName
        // biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0 controls from suggested CSV filename
        .replace(/[\x00-\x1f\x7f]+/g, '')
        .replaceAll('\\', '/')
        .split('/')
        .map((part) => part.trim())
        .filter((part) => part.length > 0 && part !== '.' && part !== '..')
        .at(-1)
      const stem = (base ?? 'table')
        .replace(/\.csv$/i, '')
        .replace(/[<>:"/\\|?*]+/g, '-')
        .replace(/^\.+/, '')
        .slice(0, 80)
        .trim()
      const suggestedName = `${stem || 'table'}.csv`
      if (!deps.saveCsvFile) {
        throw new Error('CSV save dialog handler is unavailable')
      }
      return {
        handled: true,
        value: await deps.saveCsvFile(input.csv, suggestedName),
      }
    }
    case 'openMessageLink':
      return { handled: true, value: await deps.openExternalUrl(request.url) }
    case 'chooseFolder':
      return { handled: true, value: await deps.chooseFolder() }
    case 'chooseFiles':
      return { handled: true, value: await deps.chooseFiles() }
    case 'readClipboardFiles':
      return {
        handled: true,
        value: deps.readClipboardFiles ? await deps.readClipboardFiles() : [],
      }
    case 'getTerminalProfile':
      return {
        handled: true,
        value: await (
          deps.getTerminalProfile ??
          (() => resolveTerminalProfileForUserData(deps.userDataDir))
        )(),
      }
    case 'getTerminalBundledFonts': {
      if (!isKnownTerminalAppId(request.appId)) {
        throw new Error('Unsupported terminal application id')
      }
      return {
        handled: true,
        value: await (
          deps.getTerminalBundledFonts ??
          ((appId) => resolveTerminalBundledFonts(appId))
        )(request.appId),
      }
    }
    case 'databaseSize':
      if (!deps.disconnected) return { handled: false }
      return { handled: true, value: await readDatabaseSize(deps.agentDir) }
    case 'revealPath': {
      if (!deps.disconnected) return { handled: false }
      const trimmed =
        typeof request.path === 'string' ? request.path.trim() : ''
      if (!trimmed || trimmed.includes('\0') || !isAbsolute(trimmed)) {
        throw new Error(
          'Only absolute Vela, project, or workspace paths can be revealed',
        )
      }
      const extra = partitionExtraOpenFolderRoots(deps.extraOpenFolderRoots)
      if (
        !isAllowedRevealPath(trimmed, [deps.agentDir, ...extra.prefixRoots])
      ) {
        throw new Error(
          'Cannot reveal a path outside the Vela data folder while the background service is disconnected',
        )
      }
      deps.revealFile(canonicalizeExistingOrResolve(trimmed))
      return { handled: true, value: undefined }
    }
    case 'openFolderInApp': {
      if (!deps.disconnected) return { handled: false }
      if (request.target !== 'editor' && request.target !== 'terminal') {
        throw new Error('Unsupported application target')
      }
      const prefs = loadPreferences(deps.userDataDir)
      const extra = partitionExtraOpenFolderRoots(deps.extraOpenFolderRoots)
      const allowedRoots = [
        ...(prefs.pinnedWorkspaces ?? []),
        ...deps.cachedLocalProjectRoots,
        ...extra.prefixRoots,
      ]
      const resolved = await validateAllowedExistingDirectory(
        request.path,
        allowedRoots,
        'Cannot open a folder outside pinned workspaces or cached local projects while the background service is disconnected',
        extra.exactOnlyRoots,
      )
      if (deps.openFolder) {
        await deps.openFolder(resolved, request.target)
      } else {
        await openFolderInExternalApp(resolved, request.target, {
          defaultTerminal: prefs.defaultTerminal,
        })
      }
      return { handled: true, value: undefined }
    }
    case 'savePreferences': {
      if (!deps.disconnected) return { handled: false }
      if (request.input.defaultDriver !== undefined) {
        throw new Error(
          'Cannot change the default engine while the background service is disconnected. Reconnect and try again.',
        )
      }
      if (!deps.lastRuntimeSettings) {
        throw new Error(
          'Cannot save preferences offline before settings have been loaded. Reconnect and try again.',
        )
      }
      const saved = savePreferences(request.input, deps.userDataDir)
      deps.onPreferencesSaved(saved)
      return {
        handled: true,
        value: applyDesktopPreferences(
          deps.lastRuntimeSettings,
          deps.userDataDir,
          deps.appInfo,
          deps.getSystemLanguages?.() ?? [],
        ),
      }
    }
    default:
      return { handled: false }
  }
}

export async function listAvailableChannels(
  rt: VelaRuntime,
  isLarkEnabled: () => Promise<boolean>,
) {
  const state = await rt.settings.get().catch(() => undefined)
  const larkAvailable = state
    ? state.lark.enabled && !state.lark.startupError
    : await isLarkEnabled()
  return [
    { name: 'local', description: 'Work on this computer' },
    ...(larkAvailable ? [{ name: 'lark', description: 'Lark' }] : []),
  ]
}

export async function openEnabledLarkChat(
  rt: VelaRuntime,
  chatId: string,
  isLarkEnabled: () => Promise<boolean>,
  openExternal: (url: string) => Promise<void>,
): Promise<void> {
  if (!(await isLarkEnabled())) {
    throw new Error('Lark is not available in this app')
  }
  const chats = await rt.channels.chats('lark').catch(() => [])
  if (!chats.some((chat) => chat.chatId === chatId)) {
    throw new Error('Open a Lark group that is enabled in this app')
  }
  await openExternal(
    `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`,
  )
}
