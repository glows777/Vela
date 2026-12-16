import { execFile, spawn } from 'node:child_process'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import type { RuntimeSettingsState, VelaRuntime } from '@glows777/vela'
import type {
  AppInfo,
  Connection,
  DatabaseStorageInfo,
  DesktopPreferences,
  ExternalAppTarget,
  Request,
  SettingsState,
} from '../shared/bridge.ts'
import type { EngineId } from '../shared/engine.ts'
import {
  resolveGlobalDefaultDriver,
  validateDefaultDriver,
} from './engine-selection.ts'
import { loadPreferences, savePreferences } from './preferences.ts'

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
      await run(MAC_OPEN_BIN, ['-a', 'Terminal', dirPath])
      return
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
      const terminals: readonly [string, readonly string[]][] = [
        ['xdg-terminal-exec', []],
        ['x-terminal-emulator', []],
        ['gnome-terminal', ['--working-directory', dirPath]],
        ['konsole', ['--workdir', dirPath]],
        ['alacritty', ['--working-directory', dirPath]],
        ['kitty', ['--directory', dirPath]],
        ['xterm', []],
      ]
      for (const [cmd, args] of terminals) {
        try {
          await run(cmd, args, { cwd: dirPath, detached: true })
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
): SettingsState {
  const prefs = loadPreferences(userDataDir)
  return {
    ...state,
    ...(prefs.defaultDriver ? { defaultDriver: prefs.defaultDriver } : {}),
    notificationsMuted: prefs.notificationsMuted === true,
    stopDaemonOnQuit: prefs.stopDaemonOnQuit,
    theme: prefs.theme,
    chatTextSize: prefs.chatTextSize,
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
