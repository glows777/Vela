/**
 * Host Bridge configuration persistence (`~/.vela/mobile-bridge.json`, mode 0600),
 * 256-bit Bearer token management with constant-time verification, and bind-host
 * safety enforcement (defaults to `127.0.0.1`, supports `--host tailscale`, and
 * hard-rejects `0.0.0.0` / `::`).
 */

import { execFileSync } from 'node:child_process'
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { isRecord } from '../main/herdr/model.ts'
import {
  BRIDGE_DEFAULT_HOST,
  type BridgeNotificationSettings,
  DEFAULT_BRIDGE_NOTIFICATION_SETTINGS,
  validateNotificationSettingsPatch,
} from './protocol.ts'

const TOKEN_BYTES = 32
const MIN_TOKEN_LENGTH = 32
const TAILSCALE_TIMEOUT_MS = 3_000
const LOOPBACK_HOSTS = new Map<string, string>([
  ['127.0.0.1', '127.0.0.1'],
  ['localhost', 'localhost'],
  ['::1', '::1'],
  ['[::1]', '::1'],
])
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in bind host
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/

export type BridgeConfig = {
  version: 1
  serverId: string
  serverName: string
  token: string
  notifications: BridgeNotificationSettings
}

export type BridgeConfigPathOptions = {
  configPath?: string
  velaDir?: string
  home?: string
  env?: Record<string, string | undefined>
}

function resolveBridgeConfigPath(
  options: BridgeConfigPathOptions = {},
): string {
  if (options.configPath?.trim()) return options.configPath.trim()
  const env = options.env ?? process.env
  const envOverride = env.VELA_BRIDGE_CONFIG?.trim()
  if (envOverride) return envOverride
  const velaDir =
    options.velaDir?.trim() ||
    env.VELA_DIR?.trim() ||
    join(options.home ?? homedir(), '.vela')
  return join(velaDir, 'mobile-bridge.json')
}

function generateBridgeToken(): string {
  return randomBytes(TOKEN_BYTES).toString('hex')
}

export function defaultBridgeServerName(): string {
  const raw = hostname().trim()
  return raw.replace(/\.local$/i, '') || 'Vela Host'
}

function sanitizeLoadedConfig(raw: unknown, filePath: string): BridgeConfig {
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid Host Bridge config at ${filePath}: expected JSON object`,
    )
  }
  const serverId = typeof raw.serverId === 'string' ? raw.serverId.trim() : ''
  const token = typeof raw.token === 'string' ? raw.token.trim() : ''
  const serverName =
    typeof raw.serverName === 'string' && raw.serverName.trim()
      ? raw.serverName.trim()
      : defaultBridgeServerName()
  if (!serverId) {
    throw new Error(
      `Invalid Host Bridge config at ${filePath}: missing serverId`,
    )
  }
  if (token.length < MIN_TOKEN_LENGTH || CONTROL_CHARS_RE.test(token)) {
    throw new Error(
      `Invalid Host Bridge config at ${filePath}: token must be at least ${MIN_TOKEN_LENGTH} printable characters`,
    )
  }
  let notifications: BridgeNotificationSettings = {
    ...DEFAULT_BRIDGE_NOTIFICATION_SETTINGS,
  }
  if (raw.notifications !== undefined) {
    const patch = validateNotificationSettingsPatch(raw.notifications)
    notifications = {
      ...DEFAULT_BRIDGE_NOTIFICATION_SETTINGS,
      ...patch,
    }
  }
  return {
    version: 1,
    serverId,
    serverName,
    token,
    notifications,
  }
}

function saveBridgeConfig(
  config: BridgeConfig,
  options: BridgeConfigPathOptions = {},
): string {
  const filePath = resolveBridgeConfigPath(options)
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(config, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    chmodSync(tmpPath, 0o600)
    renameSync(tmpPath, filePath)
    chmodSync(filePath, 0o600)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
  return filePath
}

export function readBridgeConfigIfPresent(
  options: BridgeConfigPathOptions & { serverName?: string } = {},
): { config: BridgeConfig; path: string } | null {
  const filePath = resolveBridgeConfigPath(options)
  let rawText: string
  try {
    rawText = readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return null
    }
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Could not read Host Bridge config at ${filePath}: ${detail}`,
    )
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Malformed Host Bridge config JSON at ${filePath}: ${detail}`,
    )
  }
  const config = sanitizeLoadedConfig(parsed, filePath)
  if (options.serverName?.trim()) {
    config.serverName = options.serverName.trim()
  }
  return { config, path: filePath }
}

export function loadOrCreateBridgeConfig(
  options: BridgeConfigPathOptions & { serverName?: string } = {},
): { config: BridgeConfig; path: string; created: boolean } {
  const existing = readBridgeConfigIfPresent(options)
  if (existing) {
    return { ...existing, created: false }
  }
  const filePath = resolveBridgeConfigPath(options)
  const fresh: BridgeConfig = {
    version: 1,
    serverId: randomUUID(),
    serverName: options.serverName?.trim() || defaultBridgeServerName(),
    token: generateBridgeToken(),
    notifications: { ...DEFAULT_BRIDGE_NOTIFICATION_SETTINGS },
  }
  saveBridgeConfig(fresh, { configPath: filePath })
  return { config: fresh, path: filePath, created: true }
}

export function rotateBridgeToken(
  options: BridgeConfigPathOptions & { serverName?: string } = {},
): { config: BridgeConfig; path: string } {
  const loaded = loadOrCreateBridgeConfig(options)
  const next: BridgeConfig = {
    ...loaded.config,
    token: generateBridgeToken(),
  }
  saveBridgeConfig(next, { configPath: loaded.path })
  return { config: next, path: loaded.path }
}

export type BridgeConfigStore = {
  readonly config: BridgeConfig
  readonly configPath: string
  syncFromDisk(options?: {
    strict?: boolean
    onError?: (err: unknown) => void
  }): boolean
  rotateToken(): BridgeConfig
  updateNotifications(
    patch: Partial<BridgeNotificationSettings>,
  ): BridgeNotificationSettings
}

function statConfigStamp(filePath: string): string {
  if (!filePath) return ''
  try {
    const st = statSync(filePath)
    return `${st.ino}:${st.size}:${st.mtimeMs}`
  } catch {
    return ''
  }
}

/**
 * Stat-cached live config store for a running Host Bridge.
 * Detects out-of-band `bridge:pair --rotate` updates without clobbering
 * rotated tokens when persisting notification settings.
 */
export function createBridgeConfigStore(options: {
  initialConfig?: BridgeConfig
  configOptions?: BridgeConfigPathOptions
  serverName?: string
}): BridgeConfigStore {
  const loaded = options.initialConfig
    ? {
        config: {
          ...options.initialConfig,
          notifications: { ...options.initialConfig.notifications },
        },
        path: options.configOptions?.configPath ?? '',
      }
    : loadOrCreateBridgeConfig({
        ...options.configOptions,
        serverName: options.serverName,
      })
  const config = loaded.config
  const configPath = loaded.path
  let lastStamp = statConfigStamp(configPath)

  const syncFromDisk = (
    syncOpts: { strict?: boolean; onError?: (err: unknown) => void } = {},
  ): boolean => {
    if (!configPath) return false
    const stamp = statConfigStamp(configPath)
    if (!syncOpts.strict && stamp && stamp === lastStamp) return false
    try {
      const reloaded = loadOrCreateBridgeConfig({
        configPath,
        serverName: options.serverName,
      })
      const tokenChanged = reloaded.config.token !== config.token
      config.serverId = reloaded.config.serverId
      config.serverName = reloaded.config.serverName
      config.token = reloaded.config.token
      config.notifications = { ...reloaded.config.notifications }
      lastStamp = statConfigStamp(configPath)
      return tokenChanged
    } catch (error) {
      if (syncOpts.strict) throw error
      syncOpts.onError?.(error)
      return false
    }
  }

  return {
    config,
    configPath,
    syncFromDisk,
    rotateToken() {
      syncFromDisk({ strict: true })
      config.token = generateBridgeToken()
      if (configPath) {
        saveBridgeConfig(config, { configPath })
        lastStamp = statConfigStamp(configPath)
      }
      return {
        ...config,
        notifications: { ...config.notifications },
      }
    },
    updateNotifications(patch) {
      syncFromDisk({ strict: true })
      config.notifications = {
        ...config.notifications,
        ...patch,
      }
      if (configPath) {
        saveBridgeConfig(config, { configPath })
        lastStamp = statConfigStamp(configPath)
      }
      return { ...config.notifications }
    },
  }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/** Constant-time RFC 6750 Bearer token check. */
export function verifyBearerHeader(
  header: string | null | undefined,
  expectedToken: string,
): boolean {
  if (!header || !expectedToken) return false
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  if (!match?.[1]) return false
  return timingSafeEqual(sha256(match[1]), sha256(expectedToken))
}

/** Returns true when `ip` is a valid IPv4 address in the Tailscale CGNAT range (`100.64.0.0/10`). */
export function isTailscaleIpv4(ip: string): boolean {
  const match = IPV4_RE.exec(ip.trim())
  if (!match) return false
  const octets = match.slice(1).map((part) => Number.parseInt(part, 10))
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false
  }
  return octets[0] === 100 && octets[1]! >= 64 && octets[1]! <= 127
}

type RunExecSync = (
  file: string,
  args: readonly string[],
  options: { timeout: number; encoding: 'utf8' },
) => string

export function detectTailscaleIpv4(
  runExec: RunExecSync = execFileSync,
): string {
  let stdout: string
  try {
    stdout = runExec('tailscale', ['ip', '-4'], {
      timeout: TAILSCALE_TIMEOUT_MS,
      encoding: 'utf8',
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(
      `Could not detect Tailscale IPv4 via "tailscale ip -4": ${detail}`,
    )
  }
  for (const line of stdout.split(/\r?\n/)) {
    const candidate = line.trim()
    if (isTailscaleIpv4(candidate)) return candidate
  }
  throw new Error(
    `No Tailscale 100.64.0.0/10 IPv4 address returned by "tailscale ip -4": ${stdout.trim() || '(empty)'}`,
  )
}

/**
 * Validates a Host Bridge `--host` option against a strict allowlist without
 * resolving `"tailscale"` (suitable for LaunchAgent plist generation).
 * Permits only loopback (`127.0.0.1`, `localhost`, `::1`, `[::1]`), `"tailscale"`,
 * or an explicit Tailscale CGNAT IPv4 (`100.64.0.0/10`).
 */
export function assertValidBindHostOption(rawHost?: string): string {
  const trimmed = rawHost?.trim() ?? ''
  if (!trimmed) return BRIDGE_DEFAULT_HOST
  if (CONTROL_CHARS_RE.test(trimmed) || /\s/.test(trimmed)) {
    throw new TypeError(`Invalid bind host: ${JSON.stringify(rawHost)}`)
  }
  const lower = trimmed.toLowerCase()
  const loopback = LOOPBACK_HOSTS.get(lower)
  if (loopback !== undefined) return loopback
  if (lower === 'tailscale') return 'tailscale'
  if (isTailscaleIpv4(trimmed)) return trimmed
  throw new Error(
    `Refusing to bind Host Bridge to disallowed address "${trimmed}". Only loopback ("127.0.0.1", "localhost", "::1"), "tailscale", or a Tailscale 100.64.0.0/10 IPv4 address is permitted.`,
  )
}

/**
 * Validates and resolves the Host Bridge listen address.
 * Defaults to `127.0.0.1`, resolves `tailscale` to the local Tailnet IPv4,
 * and rejects all wildcard, LAN, and public bind addresses.
 */
export function resolveBindHost(
  rawHost?: string,
  deps?: { runExec?: RunExecSync },
): string {
  const validated = assertValidBindHostOption(rawHost)
  if (validated === 'tailscale') {
    return detectTailscaleIpv4(deps?.runExec)
  }
  return validated
}
