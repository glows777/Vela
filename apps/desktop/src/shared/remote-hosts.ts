/**
 * Shared serializable multi-host identity, `ProjectKey`, `bridge:<hostId>:`
 * terminal virtualization helpers, and sanitized `window.vela.remoteHosts` IPC
 * contract.
 *
 * Strictly free of runtime `zod`, Node, Electron, and Bun imports so main,
 * preload, bridge, and renderer share one clean boundary.
 */

export const LOCAL_PROJECT_HOST_ID = 'local' as const

export const REMOTE_HOST_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/

const BRIDGE_TERMINAL_PREFIX = 'bridge:'

const BRIDGE_TERMINAL_ADDRESS_RE = /^bridge:([a-z0-9][a-z0-9_-]{0,47}):(.+)$/

const MAX_REMOTE_HOST_ID_LENGTH = 48
const DERIVED_ID_PREFIX_LENGTH = 12

export const REMOTE_HOSTS_REQUEST = 'vela:remote-hosts:request'
export const REMOTE_HOSTS_EVENT = 'vela:remote-hosts:event'

export type RemoteHostId = string

type ProjectHostId = typeof LOCAL_PROJECT_HOST_ID | RemoteHostId

export type ProjectKey = string

export type ParsedProjectKey = {
  hostId: ProjectHostId
  slug: string
}

export type ParsedBridgeTerminalAddress = {
  hostId: RemoteHostId
  remoteAddress: string
}

export type RemoteHostSource = 'pair_uri' | 'hc_import' | 'manual'

type RemoteHostConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'auth_required'
  | 'error'

export type TokenStorageMode = 'safeStorage' | 'private_file'

/** Non-secret persisted remote host metadata (NEVER contains auth tokens). */
export type RemoteHostConfig = {
  id: RemoteHostId
  name: string
  baseUrl: string
  serverId: string
  source: RemoteHostSource
  hcMachine?: string
  addedAt: number
  updatedAt: number
}

export type RemoteHostStatus = {
  state: RemoteHostConnectionStatus
  latencyMs: number | null
  lastConnectedAt: number | null
  error?: string
  projectsError?: string
  bridgeVersion?: string
  coreVersion?: string | null
}

/** Renderer-safe host summary — strictly excludes tokens and ciphertext. */
export type RemoteHostSummary = RemoteHostConfig & {
  status: RemoteHostStatus
  hasToken: boolean
  tokenStorage: TokenStorageMode
}

type RemoteHostDiscoveryVia =
  | 'tailscale-serve'
  | 'tailscale-ip'
  | 'hc-machine-ip'

type RemoteHostDiscoveryErrorCode =
  | 'invalid_machine'
  | 'exec_failed'
  | 'unsafe_config'
  | 'bridge_not_configured'
  | 'no_endpoint'
  | 'bridge_unreachable'
  | 'auth_failed'
  | 'server_id_mismatch'
  | 'redirect_disallowed'

/** Sanitized `hc` discovery probe result — strictly excludes auth tokens. */
export type RemoteHostHcProbeResult =
  | {
      ok: true
      machine: string
      baseUrl: string
      via: RemoteHostDiscoveryVia
      serverId: string
      serverName: string
      bridgeVersion: string
      coreVersion: string | null
      alreadyImportedHostId?: RemoteHostId
    }
  | {
      ok: false
      machine: string
      code: RemoteHostDiscoveryErrorCode
      message: string
      setupHint?: string
    }

export type RemoteHostUpdateTokenInput = {
  token?: string
  uri?: string
  baseUrl?: string
  name?: string
}

export type RemoteHostsRequest =
  | { method: 'list' }
  | { method: 'addPairingUri'; uri: string; name?: string }
  | { method: 'discoverFromHc'; machine: string; port?: number }
  | { method: 'importFromHc'; machine: string; name?: string; port?: number }
  | { method: 'reconnect'; hostId: RemoteHostId }
  | ({
      method: 'updateToken'
      hostId: RemoteHostId
    } & RemoteHostUpdateTokenInput)
  | { method: 'remove'; hostId: RemoteHostId }

export type RemoteHostsEvent = {
  type: 'hosts_updated'
  hosts: RemoteHostSummary[]
}

export interface RemoteHostsBridge {
  list(): Promise<RemoteHostSummary[]>
  addPairingUri(uri: string, name?: string): Promise<RemoteHostSummary>
  discoverFromHc(
    machine: string,
    port?: number,
  ): Promise<RemoteHostHcProbeResult>
  importFromHc(
    machine: string,
    options?: { name?: string; port?: number },
  ): Promise<RemoteHostSummary>
  reconnect(hostId: RemoteHostId): Promise<RemoteHostSummary>
  updateToken(
    hostId: RemoteHostId,
    input: RemoteHostUpdateTokenInput,
  ): Promise<RemoteHostSummary>
  remove(hostId: RemoteHostId): Promise<boolean>
  onEvent(listener: (event: RemoteHostsEvent) => void): () => void
}

export function createDefaultRemoteHostStatus(): RemoteHostStatus {
  return {
    state: 'disconnected',
    latencyMs: null,
    lastConnectedAt: null,
  }
}

export function isLocalProjectHostId(hostId?: string | null): boolean {
  return !hostId || hostId === LOCAL_PROJECT_HOST_ID
}

/** Returns true when `value` is a valid non-local `RemoteHostId`. */
export function isValidRemoteHostId(value: string): boolean {
  return (
    typeof value === 'string' &&
    value !== LOCAL_PROJECT_HOST_ID &&
    REMOTE_HOST_ID_RE.test(value)
  )
}

/** Validates a remote host ID, rejecting `'local'` and unsafe characters. */
export function assertValidRemoteHostId(value: string): RemoteHostId {
  if (!isValidRemoteHostId(value)) {
    throw new TypeError(
      `Invalid remote host ID "${String(value)}": must match ${REMOTE_HOST_ID_RE.source} and cannot be "${LOCAL_PROJECT_HOST_ID}".`,
    )
  }
  return value
}

/**
 * Derives a stable, collision-free `RemoteHostId` from the remote Bridge
 * `serverId` (defaulting to the first 12 lowercase alphanumeric chars).
 */
export function deriveRemoteHostId(
  serverId: string,
  existingIds?: Iterable<string>,
): RemoteHostId {
  const existing = new Set(existingIds ?? [])
  const cleaned = serverId
    .toLowerCase()
    .replaceAll('-', '')
    .replace(/[^a-z0-9_]/g, '')
    .replace(/^[^a-z0-9]+/, '')
  let base = cleaned.slice(0, DERIVED_ID_PREFIX_LENGTH)
  if (!base || base === LOCAL_PROJECT_HOST_ID) {
    base = 'remote'
  }
  if (!existing.has(base) && isValidRemoteHostId(base)) {
    return base
  }
  for (let suffix = 2; suffix < 10_000; suffix++) {
    const tag = `-${suffix}`
    const candidate = `${base.slice(0, MAX_REMOTE_HOST_ID_LENGTH - tag.length)}${tag}`
    if (!existing.has(candidate) && isValidRemoteHostId(candidate)) {
      return candidate
    }
  }
  throw new Error('Unable to derive a unique remote host ID without collision.')
}

/**
 * Formats a composite `ProjectKey`: `<slug>` for local projects and
 * `@<hostId>/<slug>` for remote host projects.
 */
export function formatProjectKey(
  hostId: string | null | undefined,
  slug: string,
): ProjectKey {
  if (typeof slug !== 'string' || !slug.trim()) {
    throw new TypeError('Project slug must be a non-empty string.')
  }
  if (isLocalProjectHostId(hostId)) return slug
  return `@${assertValidRemoteHostId(hostId!)}/${slug}`
}

/**
 * Parses a composite `ProjectKey` into `{ hostId, slug }`.
 * Local keys return `hostId: 'local'`; valid `@<hostId>/<slug>` keys return
 * the remote `hostId` and pure `<slug>`.
 */
export function parseProjectKey(key: ProjectKey): ParsedProjectKey {
  if (key.startsWith('@')) {
    const slashIdx = key.indexOf('/')
    if (slashIdx > 1) {
      const candidateHost = key.slice(1, slashIdx)
      const slug = key.slice(slashIdx + 1)
      if (
        isValidRemoteHostId(candidateHost) &&
        slug.length > 0 &&
        !slug.includes('/')
      ) {
        return { hostId: candidateHost, slug }
      }
    }
  }
  return { hostId: LOCAL_PROJECT_HOST_ID, slug: key }
}

/** Returns true when `address` uses the `bridge:` remote virtualization namespace. */
export function isBridgeTerminalAddress(address: string): boolean {
  return (
    typeof address === 'string' && address.startsWith(BRIDGE_TERMINAL_PREFIX)
  )
}

/** Formats a remote host terminal address as `bridge:<hostId>:<remoteAddress>`. */
export function formatBridgeTerminalAddress(
  hostId: RemoteHostId,
  remoteAddress: string,
): string {
  const validHostId = assertValidRemoteHostId(hostId)
  if (typeof remoteAddress !== 'string' || remoteAddress.length === 0) {
    throw new TypeError('Remote terminal address must be a non-empty string.')
  }
  return `${BRIDGE_TERMINAL_PREFIX}${validHostId}:${remoteAddress}`
}

/**
 * Parses `bridge:<hostId>:<remoteAddress>` when `<hostId>` is a valid remote
 * host ID; returns `null` for local addresses or malformed/local-prefixed values.
 */
export function parseBridgeTerminalAddress(
  address: string,
): ParsedBridgeTerminalAddress | null {
  if (
    typeof address !== 'string' ||
    !address.startsWith(BRIDGE_TERMINAL_PREFIX)
  ) {
    return null
  }
  const match = BRIDGE_TERMINAL_ADDRESS_RE.exec(address)
  if (!match) return null
  const hostId = match[1]!
  const remoteAddress = match[2]!
  if (!isValidRemoteHostId(hostId) || remoteAddress.length === 0) {
    return null
  }
  return { hostId, remoteAddress }
}
