/**
 * Shared macOS/Linux GUI login-shell `PATH` hydration for Desktop main process,
 * its managed `vela daemon` child, and local Herdr side-chat spawns.
 * Kept free of `electron` imports so unit tests run directly under Bun.
 */

import { execFileSync, spawn } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir, userInfo } from 'node:os'
import path from 'node:path'

const LOGIN_PATH_TIMEOUT_MS = 2_000
const LOGIN_PATH_MAX_STDOUT_BYTES = 256 * 1024
const PATH_START_MARK = '__VELA_PATH_START__'
const PATH_END_MARK = '__VELA_PATH_END__'

/**
 * Bare POSIX system directories inherited by macOS Finder/Dock/LaunchServices
 * and Linux `.desktop` GUI launchers when no user login shell ran.
 */
const DEFAULT_POSIX_SYSTEM_PATH_DIRS = new Set([
  '/System/Cryptexes/App/usr/bin',
  '/usr/local/sbin',
  '/usr/local/bin',
  '/usr/sbin',
  '/usr/bin',
  '/sbin',
  '/bin',
  '/usr/games',
  '/usr/local/games',
  '/snap/bin',
])

let cachedLoginShellPath: string | null = null
let inFlightLoginShellPath: Promise<string> | null = null

/** Clears the cached login-shell `$PATH` probe (for deterministic unit tests). */
export function resetLoginShellPathCache(): void {
  cachedLoginShellPath = null
  inFlightLoginShellPath = null
}

function pathDelimiterFor(platform: NodeJS.Platform): string {
  return platform === 'win32' ? ';' : ':'
}

function normalizePosixDir(dir: string): string {
  const trimmed = dir.trim()
  if (trimmed.length > 1) return trimmed.replace(/\/+$/, '')
  return trimmed
}

/**
 * True when `rawPath` is empty or contains only bare OS system directories
 * (the exact signature of a macOS/Linux GUI app launch without login shell init).
 */
export function isBareSystemPath(
  rawPath: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform === 'win32') return false
  const entries = (rawPath ?? '')
    .split(':')
    .map(normalizePosixDir)
    .filter(Boolean)
  return entries.every((dir) => DEFAULT_POSIX_SYSTEM_PATH_DIRS.has(dir))
}

/** Extracts `$PATH` captured between sentinel markers from login-shell stdout. */
export function parseLoginShellPath(stdout: string): string {
  const start = stdout.indexOf(PATH_START_MARK)
  if (start < 0) return ''
  const bodyStart = start + PATH_START_MARK.length
  const end = stdout.indexOf(PATH_END_MARK, bodyStart)
  if (end < 0) return ''
  return stdout.slice(bodyStart, end).trim()
}

function resolveLoginShell(
  env: Record<string, string | undefined>,
): string | null {
  const fromEnv = env.SHELL?.trim()
  if (fromEnv) return path.isAbsolute(fromEnv) ? fromEnv : null
  try {
    const fromUser = userInfo().shell?.trim()
    if (fromUser && path.isAbsolute(fromUser)) return fromUser
  } catch {
    // userInfo() can throw in restricted containers without passwd entries.
  }
  return null
}

function buildLoginShellArgs(shell: string): string[] {
  const isFish = path.basename(shell).toLowerCase() === 'fish'
  const cmd = isFish
    ? `printf '${PATH_START_MARK}%s${PATH_END_MARK}' (string join : $PATH)`
    : `printf '${PATH_START_MARK}%s${PATH_END_MARK}' "$PATH"`
  return ['-lc', cmd]
}

function runLoginShellProbeAsync(
  shell: string,
  env: Record<string, string | undefined>,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolve) => {
    let settled = false
    let stdoutBytes = 0
    const chunks: Buffer[] = []
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (value: string) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      resolve(value)
    }

    let child: ReturnType<typeof spawn>
    try {
      child = spawn(shell, buildLoginShellArgs(shell), {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...env },
      })
    } catch {
      finish('')
      return
    }

    timer = setTimeout(() => {
      child.stdout?.destroy()
      child.kill('SIGTERM')
      finish('')
    }, timeoutMs)
    timer.unref?.()

    child.stdout?.on('data', (chunk: Buffer) => {
      if (settled) return
      stdoutBytes += chunk.length
      if (stdoutBytes > LOGIN_PATH_MAX_STDOUT_BYTES) {
        child.stdout?.destroy()
        child.kill('SIGTERM')
        finish('')
        return
      }
      chunks.push(chunk)
    })
    child.on('error', () => finish(''))
    child.on('close', (code) => {
      if (code !== 0) {
        finish('')
        return
      }
      finish(parseLoginShellPath(Buffer.concat(chunks).toString('utf8')))
    })
  })
}

/**
 * Probes `$SHELL -lc` once asynchronously with `stdin` and `stderr` ignored
 * (bounded by timeout and stdout cap). Caches results when called with `process.env`.
 */
export async function probeLoginShellPathAsync(
  env: Record<string, string | undefined> = process.env,
  options: { timeoutMs?: number; platform?: NodeJS.Platform } = {},
): Promise<string> {
  if ((options.platform ?? process.platform) === 'win32') return ''
  const useCache = env === process.env
  if (useCache && cachedLoginShellPath !== null) return cachedLoginShellPath
  if (useCache && inFlightLoginShellPath !== null) return inFlightLoginShellPath

  const shell = resolveLoginShell(env)
  if (!shell) {
    if (useCache) cachedLoginShellPath = ''
    return ''
  }

  const probe = runLoginShellProbeAsync(
    shell,
    env,
    options.timeoutMs ?? LOGIN_PATH_TIMEOUT_MS,
  ).then((parsed) => {
    if (useCache && inFlightLoginShellPath === probe) {
      cachedLoginShellPath = parsed
      inFlightLoginShellPath = null
    }
    return parsed
  })
  if (useCache) inFlightLoginShellPath = probe
  return probe
}

/** Synchronous cached `$SHELL -lc` `$PATH` lookup for sync binary-resolution callers. */
export function readLoginShellPathSync(
  env: Record<string, string | undefined> = process.env,
  options: { timeoutMs?: number; platform?: NodeJS.Platform } = {},
): string {
  if ((options.platform ?? process.platform) === 'win32') return ''
  const useCache = env === process.env
  if (useCache && cachedLoginShellPath !== null) return cachedLoginShellPath

  const shell = resolveLoginShell(env)
  if (!shell) {
    if (useCache) {
      inFlightLoginShellPath = null
      cachedLoginShellPath = ''
    }
    return ''
  }

  let parsed = ''
  try {
    const stdout = execFileSync(shell, buildLoginShellArgs(shell), {
      timeout: options.timeoutMs ?? LOGIN_PATH_TIMEOUT_MS,
      maxBuffer: LOGIN_PATH_MAX_STDOUT_BYTES,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...env },
    })
    parsed = parseLoginShellPath(stdout)
  } catch {
    parsed = ''
  }
  if (useCache) {
    inFlightLoginShellPath = null
    cachedLoginShellPath = parsed
  }
  return parsed
}

function listNvmBinDirs(homeDir: string): string[] {
  const versionsDir = path.join(homeDir, '.nvm', 'versions', 'node')
  try {
    return readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map((name) => path.join(versionsDir, name, 'bin'))
  } catch {
    return []
  }
}

function standardUserPathDirs(
  homeDir: string,
  platform: NodeJS.Platform,
  nvmDirs?: readonly string[],
): string[] {
  if (platform === 'win32') return []
  const common = [
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.bun', 'bin'),
    path.join(homeDir, '.npm-global', 'bin'),
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, '.local', 'share', 'pnpm'),
  ]
  const resolvedNvm = nvmDirs ?? listNvmBinDirs(homeDir)
  const osSpecific =
    platform === 'darwin'
      ? [
          path.join(homeDir, 'Library', 'pnpm'),
          '/opt/homebrew/bin',
          '/opt/homebrew/sbin',
          ...resolvedNvm,
          '/usr/local/bin',
        ]
      : ['/home/linuxbrew/.linuxbrew/bin', ...resolvedNvm, '/usr/local/bin']
  return [...common, ...osSpecific]
}

type CollectHydratedPathOptions = {
  homeDir?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  /** Override login-shell `$PATH` lookup (for async callers and deterministic unit tests). */
  loginPath?: string
  /** Keep only fallback dirs that exist on disk (used when writing `process.env.PATH`). */
  filterExistingFallbacks?: boolean
  /** Override directory existence check (for deterministic unit tests). */
  dirExists?: (dir: string) => boolean
  /** Override `~/.nvm` bin directory list (for deterministic unit tests). */
  nvmDirs?: readonly string[]
}

/**
 * Collects deduplicated `PATH` directories combining `env.PATH`, login-shell `$PATH`,
 * and standard user install locations. When `env.PATH` is a bare GUI system `PATH`,
 * login-shell and user install dirs precede bare system dirs so Homebrew/Bun/nvm
 * are not shadowed by `/usr/bin`.
 */
export function collectHydratedPathDirs(
  options: CollectHydratedPathOptions = {},
): string[] {
  const platform = options.platform ?? process.platform
  const delimiter = pathDelimiterFor(platform)
  const home = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const loginPath =
    options.loginPath !== undefined
      ? options.loginPath
      : readLoginShellPathSync(env, { platform })

  const envDirs = (env.PATH ?? '')
    .split(delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean)
  const loginDirs = loginPath
    .split(delimiter)
    .map((dir) => dir.trim())
    .filter((dir) => Boolean(dir) && path.isAbsolute(dir))
  const rawFallbacks = standardUserPathDirs(home, platform, options.nvmDirs)
  const exists = options.dirExists ?? existsSync
  const fallbackDirs = options.filterExistingFallbacks
    ? rawFallbacks.filter((dir) => exists(dir))
    : rawFallbacks

  let ordered: string[]
  if (isBareSystemPath(env.PATH, platform)) {
    const loginNonSystem: string[] = []
    const loginSystem: string[] = []
    for (const dir of loginDirs) {
      if (DEFAULT_POSIX_SYSTEM_PATH_DIRS.has(normalizePosixDir(dir))) {
        loginSystem.push(dir)
      } else {
        loginNonSystem.push(dir)
      }
    }
    ordered = [...loginNonSystem, ...fallbackDirs, ...loginSystem, ...envDirs]
  } else {
    ordered = [...envDirs, ...loginDirs, ...fallbackDirs]
  }

  const seen = new Set<string>()
  const unique: string[] = []
  for (const dir of ordered) {
    if (seen.has(dir)) continue
    seen.add(dir)
    unique.push(dir)
  }
  return unique
}

type HydrateDesktopPathOptions = {
  env?: Record<string, string | undefined>
  homeDir?: string
  platform?: NodeJS.Platform
  /** Override async login-shell `$PATH` probe (for deterministic unit tests). */
  probeLoginPath?: () => Promise<string>
  dirExists?: (dir: string) => boolean
  nvmDirs?: readonly string[]
}

/**
 * Hydrates `env.PATH` (default: `process.env.PATH`) when launched as a GUI app
 * with only bare OS system directories. Returns immediately (0ms, no subprocess,
 * no mutation) when `env.PATH` already includes non-system user/terminal dirs.
 */
export async function hydrateDesktopProcessPath(
  options: HydrateDesktopPathOptions = {},
): Promise<string> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  if (!isBareSystemPath(env.PATH, platform)) {
    return env.PATH ?? ''
  }

  const loginPath = options.probeLoginPath
    ? await options.probeLoginPath()
    : await probeLoginShellPathAsync(env, { platform })
  const dirs = collectHydratedPathDirs({
    env,
    homeDir: options.homeDir,
    platform,
    loginPath,
    filterExistingFallbacks: true,
    dirExists: options.dirExists,
    nvmDirs: options.nvmDirs,
  })
  const hydrated = dirs.join(pathDelimiterFor(platform))
  if (hydrated) env.PATH = hydrated
  return hydrated
}
