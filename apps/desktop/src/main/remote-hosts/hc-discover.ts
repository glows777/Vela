/**
 * Shell-free, read-only one-click Host Bridge discovery over connected `hc`
 * machines (`hc exec --on <machine> --timeout 10` or `HerdrClient.machineExec`).
 *
 * Security invariants:
 * - Zero shell interpolation: executes Python 3 (with Node fallback) via argv.
 * - Verifies remote `~/.vela/mobile-bridge.json` is a regular, non-symlink,
 *   non-hardlink (`nlink === 1`), owner-matched, `0600` private file (`O_NOFOLLOW`).
 * - Discovers reachable endpoints in strict priority order:
 *   (a) Tailnet-private Tailscale Serve HTTPS (`parseTailscaleServeUrl`, ignoring Funnel)
 *   (b) `tailscale ip -4` + port (`BRIDGE_DEFAULT_PORT = 4747`)
 *   (c) SSH machine host IP if valid Tailscale `100.64.0.0/10` IPv4
 * - Validates every candidate against `assertAllowedRemoteBridgeBaseUrl`, refuses
 *   HTTP redirects (`redirect: 'manual'`), verifies `GET /v1/health` with Bearer
 *   auth, and requires exact `serverId` match before returning credentials.
 */

import { execFile } from 'node:child_process'
import { isTailscaleIpv4 } from '../../bridge/auth.ts'
import { parseTailscaleServeUrl } from '../../bridge/pair-model.ts'
import {
  BRIDGE_DEFAULT_PORT,
  type BridgeHealthResponse,
} from '../../bridge/protocol.ts'
import type { HerdrExecOptions, HerdrExecResult } from '../../shared/herdr.ts'
import { isRecord } from '../herdr/model.ts'
import { isPythonUnavailable } from '../herdr/remote-probe/exec.ts'
import {
  REMOTE_BRIDGE_DISCOVER_NODE_SCRIPT,
  REMOTE_BRIDGE_DISCOVER_PYTHON_SCRIPT,
} from './hc-discover-scripts.ts'
import {
  assertAllowedRemoteBridgeBaseUrl,
  assertValidBridgeToken,
  formatSanitizedBridgeError,
  redactBridgeSecrets,
} from './url-policy.ts'

export {
  REMOTE_BRIDGE_DISCOVER_NODE_SCRIPT,
  REMOTE_BRIDGE_DISCOVER_PYTHON_SCRIPT,
}

const DEFAULT_EXEC_TIMEOUT_SEC = 10
const DEFAULT_HEALTH_TIMEOUT_MS = 6_000
const MAX_EXEC_BUFFER_BYTES = 512 * 1024
const MAX_MACHINE_NAME_LENGTH = 128
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars and whitespace in hc machine names
const INVALID_MACHINE_RE = /[\x00-\x20\x7f/\\]/

export const BRIDGE_SETUP_HINT =
  'Enable Mobile Bridge in Vela Desktop on the remote machine, or start the headless Host Bridge with: bun run --cwd apps/desktop bridge --host tailscale --print-pair'

export type RemoteHostDiscoveryErrorCode =
  | 'invalid_machine'
  | 'exec_failed'
  | 'unsafe_config'
  | 'bridge_not_configured'
  | 'no_endpoint'
  | 'bridge_unreachable'
  | 'auth_failed'
  | 'server_id_mismatch'
  | 'redirect_disallowed'

export class RemoteHostDiscoveryError extends Error {
  readonly code: RemoteHostDiscoveryErrorCode

  constructor(code: RemoteHostDiscoveryErrorCode, message: string) {
    super(message)
    this.name = 'RemoteHostDiscoveryError'
    this.code = code
  }
}

type DiscoveredRemoteHostEndpointVia =
  | 'tailscale-serve'
  | 'tailscale-ip'
  | 'hc-machine-ip'

export type DiscoveredRemoteHost = {
  baseUrl: string
  via: DiscoveredRemoteHostEndpointVia
  serverId: string
  serverName: string
  token: string
  hcMachine: string
  health: BridgeHealthResponse
}

export type VerifyRemoteBridgeHealthOptions = {
  baseUrl: string
  token: string
  expectedServerId?: string
  fetchFn?: typeof fetch
  timeoutMs?: number
}

type RemoteProbeExecResult = {
  stdout: string
  stderr: string
  code: number | null
  timedOut?: boolean
}

export type DiscoverRemoteHostOptions = {
  machine: string
  machineHost?: string
  machineTarget?: string
  port?: number
  timeoutSec?: number
  healthTimeoutMs?: number
  machineExec?: (opts: HerdrExecOptions) => Promise<HerdrExecResult>
  execHcCli?: (
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<RemoteProbeExecResult>
  fetchFn?: typeof fetch
}

type ProbeOutput =
  | {
      ok: true
      serverId: string
      serverName: string
      token: string
      hostname: string | null
      configuredPort: number | null
      tailscaleServeJson: string | null
      tailscaleIpv4s: string[]
    }
  | {
      ok: false
      status: string
      reason: string
      mode?: string
      detail?: string
    }

function assertValidHcMachineName(machine: string): string {
  const trimmed = machine.trim()
  if (
    !trimmed ||
    trimmed === 'local' ||
    trimmed.startsWith('-') ||
    trimmed.length > MAX_MACHINE_NAME_LENGTH ||
    INVALID_MACHINE_RE.test(trimmed)
  ) {
    throw new RemoteHostDiscoveryError(
      'invalid_machine',
      `Invalid hc machine name "${machine}".`,
    )
  }
  return trimmed
}

function extractHostCandidate(raw: string | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const withoutUser = trimmed.includes('@')
    ? trimmed.slice(trimmed.lastIndexOf('@') + 1)
    : trimmed
  if (withoutUser.startsWith('[')) {
    const end = withoutUser.indexOf(']')
    return end > 1 ? withoutUser.slice(1, end) : null
  }
  const colonIdx = withoutUser.indexOf(':')
  return colonIdx > 0 ? withoutUser.slice(0, colonIdx) : withoutUser
}

function runExecFile(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<RemoteProbeExecResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        shell: false,
        timeout: timeoutMs,
        encoding: 'utf8',
        maxBuffer: MAX_EXEC_BUFFER_BYTES,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '', code: 0 })
          return
        }
        const err = error as NodeJS.ErrnoException & {
          code?: number | string
          killed?: boolean
        }
        resolve({
          stdout: stdout ?? '',
          stderr: stderr || err.message || String(error),
          code: typeof err.code === 'number' ? err.code : null,
          timedOut: err.killed === true,
        })
      },
    )
  })
}

function runHcCliDefault(
  args: readonly string[],
  timeoutMs: number,
): Promise<RemoteProbeExecResult> {
  return runExecFile('hc', args, timeoutMs)
}

async function runRemoteArgv(
  options: DiscoverRemoteHostOptions,
  machine: string,
  argv: readonly string[],
  timeoutSec: number,
): Promise<RemoteProbeExecResult> {
  if (options.machineExec) {
    const res = await options.machineExec({
      on: machine,
      argv: [...argv],
      timeout: timeoutSec,
    })
    return {
      stdout: res.stdout,
      stderr: res.stderr,
      code: res.code,
      timedOut: res.timed_out,
    }
  }
  const execCli = options.execHcCli ?? runHcCliDefault
  return await execCli(
    ['exec', '--on', machine, '--timeout', String(timeoutSec), '--', ...argv],
    (timeoutSec + 5) * 1000,
  )
}

function parseProbeJson(stdout: string): ProbeOutput {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch (error) {
    throw new RemoteHostDiscoveryError(
      'exec_failed',
      `Malformed JSON returned by remote Bridge probe: ${formatSanitizedBridgeError(error)}`,
    )
  }
  if (!isRecord(parsed) || typeof parsed.ok !== 'boolean') {
    throw new RemoteHostDiscoveryError(
      'exec_failed',
      'Unexpected payload returned by remote Bridge probe.',
    )
  }
  if (parsed.ok === false) {
    return {
      ok: false,
      status: typeof parsed.status === 'string' ? parsed.status : 'unknown',
      reason: typeof parsed.reason === 'string' ? parsed.reason : 'unknown',
      ...(typeof parsed.mode === 'string' ? { mode: parsed.mode } : {}),
      ...(typeof parsed.detail === 'string' ? { detail: parsed.detail } : {}),
    }
  }
  const serverId =
    typeof parsed.serverId === 'string' ? parsed.serverId.trim() : ''
  const rawToken = typeof parsed.token === 'string' ? parsed.token.trim() : ''
  if (!serverId || !rawToken) {
    throw new RemoteHostDiscoveryError(
      'unsafe_config',
      'Remote ~/.vela/mobile-bridge.json is missing required serverId or token.',
    )
  }
  let token: string
  try {
    token = assertValidBridgeToken(rawToken)
  } catch (error) {
    throw new RemoteHostDiscoveryError(
      'unsafe_config',
      `Invalid token in remote ~/.vela/mobile-bridge.json: ${formatSanitizedBridgeError(error, [rawToken])}`,
    )
  }
  const rawName =
    typeof parsed.serverName === 'string' ? parsed.serverName.trim() : ''
  const hostname =
    typeof parsed.hostname === 'string' && parsed.hostname.trim()
      ? parsed.hostname.trim().replace(/\.local$/i, '')
      : null
  const configuredPort =
    typeof parsed.configuredPort === 'number' &&
    Number.isInteger(parsed.configuredPort) &&
    parsed.configuredPort >= 1 &&
    parsed.configuredPort <= 65_535
      ? parsed.configuredPort
      : null
  const tailscaleServeJson =
    typeof parsed.tailscaleServeJson === 'string'
      ? parsed.tailscaleServeJson
      : null
  const tailscaleIpv4s = Array.isArray(parsed.tailscaleIpv4s)
    ? parsed.tailscaleIpv4s.filter(
        (item): item is string => typeof item === 'string',
      )
    : []

  return {
    ok: true,
    serverId,
    serverName: rawName || hostname || 'Remote Host',
    token,
    hostname,
    configuredPort,
    tailscaleServeJson,
    tailscaleIpv4s,
  }
}

function parseHealthResponse(
  raw: unknown,
  baseUrl: string,
): BridgeHealthResponse {
  if (!isRecord(raw) || raw.ok !== true) {
    throw new RemoteHostDiscoveryError(
      'bridge_unreachable',
      `Remote Host Bridge at ${baseUrl}/v1/health returned an invalid health payload.`,
    )
  }
  const serverId = typeof raw.serverId === 'string' ? raw.serverId.trim() : ''
  const serverName =
    typeof raw.serverName === 'string' ? raw.serverName.trim() : ''
  const bridgeVersion =
    typeof raw.bridgeVersion === 'string' ? raw.bridgeVersion.trim() : ''
  const connection = raw.connection
  if (
    !serverId ||
    !serverName ||
    !bridgeVersion ||
    (connection !== 'connected' &&
      connection !== 'disconnected' &&
      connection !== 'unavailable' &&
      connection !== 'disabled')
  ) {
    throw new RemoteHostDiscoveryError(
      'bridge_unreachable',
      `Remote Host Bridge at ${baseUrl}/v1/health returned incomplete metadata.`,
    )
  }
  return {
    ok: true,
    bridgeVersion,
    serverId,
    serverName,
    coreVersion: typeof raw.coreVersion === 'string' ? raw.coreVersion : null,
    coreName: typeof raw.coreName === 'string' ? raw.coreName : null,
    connection,
  }
}

/**
 * Verifies a remote Host Bridge endpoint via authenticated `GET /v1/health`
 * with fail-closed URL validation, redirect rejection, and optional `serverId` check.
 */
export async function verifyRemoteBridgeHealth(
  options: VerifyRemoteBridgeHealthOptions,
): Promise<BridgeHealthResponse> {
  const baseUrl = assertAllowedRemoteBridgeBaseUrl(options.baseUrl)
  const token = assertValidBridgeToken(options.token)
  const fetchFn = options.fetchFn ?? fetch
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS

  let response: Response
  try {
    response = await fetchFn(`${baseUrl}/v1/health`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    throw new RemoteHostDiscoveryError(
      'bridge_unreachable',
      `Could not reach Remote Host Bridge at ${baseUrl}/v1/health: ${formatSanitizedBridgeError(error, [token])}`,
    )
  }

  const cancelBody = async () => {
    await response.body?.cancel().catch(() => {})
  }

  if (
    response.type === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400)
  ) {
    await cancelBody()
    throw new RemoteHostDiscoveryError(
      'redirect_disallowed',
      `Refused HTTP ${response.status || 'redirect'} redirect from ${baseUrl}/v1/health; redirects are disallowed.`,
    )
  }
  if (response.status === 401 || response.status === 403) {
    await cancelBody()
    throw new RemoteHostDiscoveryError(
      'auth_failed',
      `Authentication failed (HTTP ${response.status}) verifying ${baseUrl}/v1/health.`,
    )
  }
  if (!response.ok) {
    await cancelBody()
    throw new RemoteHostDiscoveryError(
      'bridge_unreachable',
      `Remote Host Bridge at ${baseUrl}/v1/health returned HTTP ${response.status}.`,
    )
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch (error) {
    throw new RemoteHostDiscoveryError(
      'bridge_unreachable',
      `Malformed JSON from ${baseUrl}/v1/health: ${formatSanitizedBridgeError(error, [token])}`,
    )
  }

  const health = parseHealthResponse(parsed, baseUrl)
  if (
    options.expectedServerId &&
    health.serverId !== options.expectedServerId
  ) {
    throw new RemoteHostDiscoveryError(
      'server_id_mismatch',
      `Remote Host Bridge at ${baseUrl} reported serverId "${health.serverId}", expected "${options.expectedServerId}".`,
    )
  }
  return health
}

function buildDiscoveryCandidates(input: {
  probe: Extract<ProbeOutput, { ok: true }>
  port: number
  machine: string
  machineHost?: string
  machineTarget?: string
}): Array<{ baseUrl: string; via: DiscoveredRemoteHostEndpointVia }> {
  const candidates: Array<{
    baseUrl: string
    via: DiscoveredRemoteHostEndpointVia
  }> = []
  const seen = new Set<string>()
  const push = (rawUrl: string, via: DiscoveredRemoteHostEndpointVia) => {
    try {
      const normalized = assertAllowedRemoteBridgeBaseUrl(rawUrl)
      if (seen.has(normalized)) return
      seen.add(normalized)
      candidates.push({ baseUrl: normalized, via })
    } catch {
      // Fail-closed: drop any disallowed or malformed discovered URL.
    }
  }

  // (a) Tailnet-private Tailscale Serve HTTPS (ignoring public Funnel).
  if (input.probe.tailscaleServeJson) {
    const serveUrl = parseTailscaleServeUrl(
      input.probe.tailscaleServeJson,
      input.port,
    )
    if (serveUrl) push(serveUrl, 'tailscale-serve')
  }

  // (b) `tailscale ip -4` + port.
  for (const ip of input.probe.tailscaleIpv4s) {
    if (isTailscaleIpv4(ip)) {
      push(`http://${ip}:${input.port}`, 'tailscale-ip')
      break
    }
  }

  // (c) SSH machine host IP if Tailscale `100.64.0.0/10` IPv4.
  for (const rawHost of [
    input.machineHost,
    input.machineTarget,
    input.machine,
  ]) {
    const host = extractHostCandidate(rawHost)
    if (host && isTailscaleIpv4(host)) {
      push(`http://${host}:${input.port}`, 'hc-machine-ip')
    }
  }

  return candidates
}

/**
 * Discovers a remote Vela Host Bridge on a connected `hc` machine in 1 read-only
 * probe RTT and validates live `GET /v1/health` + `serverId` match before returning.
 */
export async function discoverRemoteHostViaHc(
  options: DiscoverRemoteHostOptions,
): Promise<DiscoveredRemoteHost> {
  const machine = assertValidHcMachineName(options.machine)
  const timeoutSec = Math.max(
    1,
    Math.min(60, Math.trunc(options.timeoutSec ?? DEFAULT_EXEC_TIMEOUT_SEC)),
  )

  let execResult = await runRemoteArgv(
    options,
    machine,
    ['python3', '-c', REMOTE_BRIDGE_DISCOVER_PYTHON_SCRIPT],
    timeoutSec,
  )
  if (
    !execResult.timedOut &&
    execResult.code !== 0 &&
    isPythonUnavailable(execResult.code, execResult.stderr)
  ) {
    execResult = await runRemoteArgv(
      options,
      machine,
      ['node', '-e', REMOTE_BRIDGE_DISCOVER_NODE_SCRIPT],
      timeoutSec,
    )
  }

  if (execResult.timedOut || execResult.code !== 0) {
    const detail = formatSanitizedBridgeError(
      execResult.stderr.trim() ||
        (execResult.timedOut
          ? `Timed out after ${timeoutSec}s`
          : `Exited with code ${String(execResult.code)}`),
    )
    throw new RemoteHostDiscoveryError(
      'exec_failed',
      `Failed to probe remote machine "${machine}" via hc exec: ${detail}`,
    )
  }

  const probe = parseProbeJson(execResult.stdout)
  if (!probe.ok) {
    if (probe.status === 'not_configured') {
      throw new RemoteHostDiscoveryError(
        'bridge_not_configured',
        `Remote machine "${machine}" has no ~/.vela/mobile-bridge.json config. ${BRIDGE_SETUP_HINT}`,
      )
    }
    const safeReason = redactBridgeSecrets(probe.reason)
    if (probe.status === 'security_error') {
      const modeHint =
        probe.reason === 'unsafe_permissions'
          ? ` (mode ${probe.mode ?? 'unknown'}; fix with: chmod 600 ~/.vela/mobile-bridge.json)`
          : ''
      throw new RemoteHostDiscoveryError(
        'unsafe_config',
        `Refused remote ~/.vela/mobile-bridge.json on "${machine}" (${safeReason})${modeHint}.`,
      )
    }
    throw new RemoteHostDiscoveryError(
      'unsafe_config',
      `Could not read valid ~/.vela/mobile-bridge.json on "${machine}" (${redactBridgeSecrets(probe.status)}: ${safeReason}).`,
    )
  }

  const port = options.port ?? probe.configuredPort ?? BRIDGE_DEFAULT_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`Invalid remote Bridge port: ${String(port)}`)
  }

  const candidates = buildDiscoveryCandidates({
    probe,
    port,
    machine,
    machineHost: options.machineHost,
    machineTarget: options.machineTarget,
  })
  if (candidates.length === 0) {
    throw new RemoteHostDiscoveryError(
      'no_endpoint',
      `No safe Tailscale HTTPS or 100.64.0.0/10 endpoint discovered on "${machine}". ${BRIDGE_SETUP_HINT}`,
    )
  }

  const errors: string[] = []
  for (const candidate of candidates) {
    try {
      const health = await verifyRemoteBridgeHealth({
        baseUrl: candidate.baseUrl,
        token: probe.token,
        expectedServerId: probe.serverId,
        fetchFn: options.fetchFn,
        timeoutMs: options.healthTimeoutMs,
      })
      return {
        baseUrl: candidate.baseUrl,
        via: candidate.via,
        serverId: health.serverId,
        serverName: health.serverName || probe.serverName,
        token: probe.token,
        hcMachine: machine,
        health,
      }
    } catch (error) {
      if (
        error instanceof RemoteHostDiscoveryError &&
        (error.code === 'server_id_mismatch' ||
          error.code === 'auth_failed' ||
          error.code === 'redirect_disallowed')
      ) {
        // Hard-stop on security/identity failures; never downgrade from HTTPS to HTTP.
        throw error
      }
      errors.push(
        `${candidate.baseUrl}: ${formatSanitizedBridgeError(error, [probe.token])}`,
      )
    }
  }

  throw new RemoteHostDiscoveryError(
    'bridge_unreachable',
    `Remote Host Bridge on "${machine}" did not respond on any discovered endpoint (${errors.join('; ')}). ${BRIDGE_SETUP_HINT}`,
  )
}
