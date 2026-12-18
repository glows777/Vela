/**
 * Official 5-level `herdr-core` socket discovery (`herdr-core/docs/security.md`),
 * plus `VELA_HERDR_SOCKET` override/disable for tests and packaging.
 */

import { execFile } from 'node:child_process'
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const MAX_CONFIG_BYTES = 1024 * 1024
const LOGIN_SHELL_ENV_TIMEOUT_MS = 1_500
const ENV_START_MARK = '__VELA_HC_ENV_START__'
const ENV_END_MARK = '__VELA_HC_ENV_END__'
const LOGIN_SHELL_ENV_KEYS = [
  'HC_SOCKET',
  'HC_SESSION',
  'XDG_CONFIG_HOME',
  'XDG_RUNTIME_DIR',
  'XDG_STATE_HOME',
] as const
const DISABLED_VALUES = new Set(['off', 'disabled', '0'])

let cachedLoginShellHerdrEnv: Record<string, string> | null = null
let inFlightLoginShellEnv: Promise<Record<string, string>> | null = null

/** Clears the cached login-shell Herdr env probe (called on explicit `Reconnect`). */
export function resetLoginShellHerdrEnvCache(): void {
  cachedLoginShellHerdrEnv = null
  inFlightLoginShellEnv = null
}

/** Parses allowlisted `KEY=VALUE` lines captured between sentinel markers. */
export function parseLoginShellHerdrEnv(
  stdout: string,
): Record<string, string> {
  const start = stdout.indexOf(ENV_START_MARK)
  if (start < 0) return {}
  const bodyStart = start + ENV_START_MARK.length
  const end = stdout.indexOf(ENV_END_MARK, bodyStart)
  if (end < 0) return {}
  const allowed = new Set<string>(LOGIN_SHELL_ENV_KEYS)
  const out: Record<string, string> = {}
  for (const line of stdout.slice(bodyStart, end).split(/\r?\n/)) {
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    const key = line.slice(0, eq).trim()
    if (!allowed.has(key)) continue
    const value = line.slice(eq + 1).trim()
    if (value) out[key] = value
  }
  return out
}

async function readLoginShellHerdrEnvAsync(
  env: Record<string, string | undefined>,
): Promise<Record<string, string>> {
  if (cachedLoginShellHerdrEnv !== null) return cachedLoginShellHerdrEnv
  if (inFlightLoginShellEnv !== null) return inFlightLoginShellEnv
  const shell = env.SHELL?.trim()
  if (!shell || !isAbsolute(shell)) {
    cachedLoginShellHerdrEnv = {}
    return cachedLoginShellHerdrEnv
  }
  const isFish = basename(shell).toLowerCase() === 'fish'
  const cmd = isFish
    ? `printf '${ENV_START_MARK}\\n'; for k in ${LOGIN_SHELL_ENV_KEYS.join(' ')}; if set -q $k; printf '%s=%s\\n' $k "$$k"; end; end; printf '${ENV_END_MARK}\\n'`
    : `printf '${ENV_START_MARK}\\n'; ${LOGIN_SHELL_ENV_KEYS.map((k) => `printf '${k}=%s\\n' "\${${k}:-}"`).join('; ')}; printf '${ENV_END_MARK}\\n'`
  const probe = execFileAsync(shell, ['-lc', cmd], {
    timeout: LOGIN_SHELL_ENV_TIMEOUT_MS,
    encoding: 'utf8',
  })
    .then(({ stdout }) => parseLoginShellHerdrEnv(stdout))
    .catch(() => ({}))
    .then((parsed) => {
      if (inFlightLoginShellEnv === probe) {
        cachedLoginShellHerdrEnv = parsed
        inFlightLoginShellEnv = null
      }
      return parsed
    })
  inFlightLoginShellEnv = probe
  return probe
}

type HerdrSocketSource =
  | 'vela-env'
  | 'hc-env'
  | 'config'
  | 'runtime'
  | 'run-user'
  | 'state'

export type HerdrSocketResolution =
  | { kind: 'disabled' }
  | {
      kind: 'socket'
      path: string
      session: string
      source: HerdrSocketSource
    }

export type ResolveHerdrSocketOptions = {
  env?: Record<string, string | undefined>
  home?: string
  platform?: NodeJS.Platform
  /** Overrides `/run/user/<uid>` existence probe (`null` forces absent). */
  userRuntimeDir?: string | null
  /** Optional login-shell env fallback map (bypasses spawning `$SHELL -lc` in tests). */
  loginShellEnv?: Record<string, string | undefined> | null
  /** Optional socket existence check (for deterministic fallback unit tests). */
  socketExists?: (socketPath: string) => boolean
}

export type SocketErrorClassification = {
  kind: 'missing' | 'stale' | 'error'
  code: string | undefined
  message: string
}

function resolveHerdrSocketFromEnv(
  env: Record<string, string | undefined>,
  options: Pick<
    ResolveHerdrSocketOptions,
    'home' | 'platform' | 'userRuntimeDir'
  >,
): HerdrSocketResolution {
  const velaOverride = env.VELA_HERDR_SOCKET?.trim()
  if (velaOverride && DISABLED_VALUES.has(velaOverride.toLowerCase())) {
    return { kind: 'disabled' }
  }

  const session = env.HC_SESSION?.trim() || 'default'
  if (velaOverride) {
    return { kind: 'socket', path: velaOverride, session, source: 'vela-env' }
  }

  const hcOverride = env.HC_SOCKET?.trim()
  if (hcOverride) {
    return { kind: 'socket', path: hcOverride, session, source: 'hc-env' }
  }

  const platform = options.platform ?? process.platform
  const home = options.home ?? (env.HOME || env.USERPROFILE || homedir())
  const configBase =
    env.XDG_CONFIG_HOME ||
    (platform === 'win32'
      ? env.APPDATA || join(home, 'AppData', 'Roaming')
      : join(home, '.config'))
  const configPath = join(configBase, 'herdr-core', 'config.toml')
  const configured = readConfiguredSocket(configPath)
  if (configured) {
    return { kind: 'socket', path: configured, session, source: 'config' }
  }

  if (platform === 'win32') {
    const account = (env.USERNAME ?? '').replace(/[^A-Za-z0-9]/g, '')
    return {
      kind: 'socket',
      path: `\\\\.\\pipe\\herdr-core-${account}-${session}.sock`,
      session,
      source: 'state',
    }
  }

  const xdgRuntime = env.XDG_RUNTIME_DIR?.trim()
  if (xdgRuntime) {
    return {
      kind: 'socket',
      path: join(xdgRuntime, 'herdr-core', `${session}.sock`),
      session,
      source: 'runtime',
    }
  }

  const runUser = resolveUserRuntimeDir(options.userRuntimeDir)
  if (runUser) {
    return {
      kind: 'socket',
      path: join(runUser, 'herdr-core', `${session}.sock`),
      session,
      source: 'run-user',
    }
  }

  const stateBase = env.XDG_STATE_HOME || join(home, '.local', 'state')
  return {
    kind: 'socket',
    path: join(stateBase, 'herdr-core', session, `${session}.sock`),
    session,
    source: 'state',
  }
}

function mergeLoginShellEnv(
  env: Record<string, string | undefined>,
  loginEnv: Record<string, string | undefined> | null | undefined,
  options: ResolveHerdrSocketOptions,
  initial: HerdrSocketResolution,
): HerdrSocketResolution {
  if (!loginEnv) return initial
  let mergedChanged = false
  const merged: Record<string, string | undefined> = { ...env }
  for (const key of LOGIN_SHELL_ENV_KEYS) {
    if (merged[key]?.trim()) continue
    const fromShell = loginEnv[key]?.trim()
    if (fromShell) {
      merged[key] = fromShell
      mergedChanged = true
    }
  }
  return mergedChanged ? resolveHerdrSocketFromEnv(merged, options) : initial
}

function shouldUseLoginShellFallback(
  initial: HerdrSocketResolution,
  options: ResolveHerdrSocketOptions,
): boolean {
  if (
    initial.kind !== 'socket' ||
    initial.source === 'vela-env' ||
    initial.source === 'hc-env'
  ) {
    return false
  }
  const platform = options.platform ?? process.platform
  if (platform !== 'darwin' && platform !== 'linux') {
    return false
  }
  const checkExists = options.socketExists ?? existsSync
  return !checkExists(initial.path)
}

/**
 * Non-blocking synchronous socket resolution: uses explicit env/config/defaults, plus
 * `options.loginShellEnv` (or an already-cached probe) when the default socket is missing.
 * Never spawns a subprocess synchronously.
 */
export function resolveHerdrSocket(
  options: ResolveHerdrSocketOptions = {},
): HerdrSocketResolution {
  const env = options.env ?? process.env
  const initial = resolveHerdrSocketFromEnv(env, options)
  if (!shouldUseLoginShellFallback(initial, options)) return initial
  const loginEnv =
    options.loginShellEnv !== undefined
      ? options.loginShellEnv
      : options.env === undefined
        ? cachedLoginShellHerdrEnv
        : null
  return mergeLoginShellEnv(env, loginEnv, options, initial)
}

/**
 * Async socket resolution for `HerdrClient`: performs a single bounded non-blocking
 * `$SHELL -lc` probe (cached until `resetLoginShellHerdrEnvCache()`) only when explicit
 * overrides are unset and the default socket is missing on macOS/Linux.
 */
export async function resolveHerdrSocketAsync(
  options: ResolveHerdrSocketOptions = {},
): Promise<HerdrSocketResolution> {
  const env = options.env ?? process.env
  const initial = resolveHerdrSocketFromEnv(env, options)
  if (!shouldUseLoginShellFallback(initial, options)) return initial
  const loginEnv =
    options.loginShellEnv !== undefined
      ? options.loginShellEnv
      : options.env === undefined
        ? await readLoginShellHerdrEnvAsync(env)
        : null
  return mergeLoginShellEnv(env, loginEnv, options, initial)
}

function resolveUserRuntimeDir(
  override: string | null | undefined,
): string | null {
  if (override !== undefined) return override
  const uid = process.getuid?.()
  if (uid === undefined) return null
  const dir = `/run/user/${uid}`
  try {
    return statSync(dir).isDirectory() ? dir : null
  } catch {
    return null
  }
}

/** Reads `config.toml` non-blockingly as a regular bounded file (never hangs on a FIFO). */
function readConfiguredSocket(configPath: string): string | null {
  let fd: number | undefined
  try {
    fd = openSync(configPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) return null
    const buf = Buffer.allocUnsafe(stat.size + 1)
    let length = 0
    while (length < buf.length) {
      const read = readSync(fd, buf, length, buf.length - length, null)
      if (read <= 0) break
      length += read
    }
    if (length > stat.size) return null
    return parseConfigSocket(buf.subarray(0, length).toString('utf8'))
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

/** Extracts a top-level `socket = "..."` (or `'...'`) entry from TOML without Bun-only APIs. */
export function parseConfigSocket(text: string): string | null {
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text
  let multiline: '"""' | "'''" | null = null
  for (const rawLine of clean.split(/\r?\n/)) {
    if (multiline !== null) {
      multiline = advanceMultiline(rawLine, multiline)
      continue
    }
    const line = rawLine.trimStart()
    if (line === '' || line.startsWith('#')) continue
    if (line.startsWith('[')) break
    const match = /^socket\s*=\s*(.+)$/.exec(line)
    if (match) {
      const value = match[1]!
      if (value.startsWith('"') && !value.startsWith('"""')) {
        return parseBasicString(value)
      }
      if (value.startsWith("'") && !value.startsWith("'''")) {
        return parseLiteralString(value)
      }
    }
    multiline = enterMultiline(line)
  }
  return null
}

function enterMultiline(line: string): '"""' | "'''" | null {
  let quote: '"' | "'" | '"""' | "'''" | null = null
  for (let i = 0; i < line.length; ) {
    const ch = line[i]
    if (quote === null) {
      if (ch === '#') break
      if (ch === '"' || ch === "'") {
        const triple = `${ch}${ch}${ch}` as '"""' | "'''"
        quote = line.startsWith(triple, i) ? triple : ch
        i += quote.length
      } else {
        i++
      }
    } else if ((quote === '"' || quote === '"""') && ch === '\\') {
      i += 2
    } else if (line.startsWith(quote, i)) {
      i += quote.length
      quote = null
    } else {
      i++
    }
  }
  return quote === '"""' || quote === "'''" ? quote : null
}

function advanceMultiline(
  line: string,
  quote: '"""' | "'''",
): '"""' | "'''" | null {
  for (let i = 0; i < line.length; ) {
    if (quote === '"""' && line[i] === '\\') {
      i += 2
    } else if (line.startsWith(quote, i)) {
      return null
    } else {
      i++
    }
  }
  return quote
}

function parseBasicString(value: string): string | null {
  let out = ''
  for (let i = 1; i < value.length; i++) {
    const ch = value[i]!
    if (ch === '"') {
      const rest = value.slice(i + 1).trim()
      if (rest !== '' && !rest.startsWith('#')) return null
      const trimmed = out.trim()
      return trimmed.length > 0 ? trimmed : null
    }
    if (ch === '\\') {
      const esc = value[++i]
      if (esc === undefined) return null
      switch (esc) {
        case '\\':
        case '"':
          out += esc
          break
        case 'n':
          out += '\n'
          break
        case 'r':
          out += '\r'
          break
        case 't':
          out += '\t'
          break
        case 'b':
          out += '\b'
          break
        case 'f':
          out += '\f'
          break
        case 'u':
        case 'U': {
          const width = esc === 'u' ? 4 : 8
          const hex = value.slice(i + 1, i + 1 + width)
          if (!new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) return null
          const cp = Number.parseInt(hex, 16)
          if (cp > 0x10_ffff || (cp >= 0xd800 && cp <= 0xdfff)) return null
          out += String.fromCodePoint(cp)
          i += width
          break
        }
        default:
          return null
      }
    } else {
      out += ch
    }
  }
  return null
}

function parseLiteralString(value: string): string | null {
  const close = value.indexOf("'", 1)
  if (close === -1) return null
  const rest = value.slice(close + 1).trim()
  if (rest !== '' && !rest.startsWith('#')) return null
  const trimmed = value.slice(1, close).trim()
  return trimmed.length > 0 ? trimmed : null
}

export function classifySocketError(
  error: unknown,
  socketPath: string,
): SocketErrorClassification {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : undefined
  if (code === 'ENOENT') {
    return {
      kind: 'missing',
      code,
      message: `herdr-core socket not found at ${socketPath}`,
    }
  }
  if (code === 'ECONNREFUSED') {
    return {
      kind: 'stale',
      code,
      message: `herdr-core socket refused connection (stale socket at ${socketPath})`,
    }
  }
  const detail = error instanceof Error ? error.message : String(error)
  return {
    kind: 'error',
    code,
    message: `herdr-core connection failed (${socketPath}): ${detail}`,
  }
}
