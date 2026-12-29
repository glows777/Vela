/**
 * Shared types and host-ID validation/derivation helpers for cross-machine
 * Remote Projects via Vela Host Bridge (`apps/desktop/src/main/remote-hosts/`).
 * Strictly Electron-free leaf module with zero runtime dependencies.
 */

export const LOCAL_PROJECT_HOST_ID = 'local' as const

export const REMOTE_HOST_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/

const MAX_REMOTE_HOST_ID_LENGTH = 48
const DERIVED_ID_PREFIX_LENGTH = 12

export type RemoteHostId = string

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

/** Main-process-only decrypted credentials; NEVER expose over Renderer IPC. */
export type RemoteHostCredentials = {
  hostId: RemoteHostId
  name: string
  baseUrl: string
  serverId: string
  token: string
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

export type ParsedPairingUri = {
  baseUrl: string
  token: string
  name: string
}

export function createDefaultRemoteHostStatus(): RemoteHostStatus {
  return {
    state: 'disconnected',
    latencyMs: null,
    lastConnectedAt: null,
  }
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
