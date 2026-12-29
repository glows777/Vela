/**
 * Main-process types and shared host-ID helpers for cross-machine Remote
 * Projects via Vela Host Bridge (`apps/desktop/src/main/remote-hosts/`).
 * Strictly Electron-free leaf module with zero runtime dependencies.
 */

export {
  assertValidRemoteHostId,
  createDefaultRemoteHostStatus,
  deriveRemoteHostId,
  isValidRemoteHostId,
  LOCAL_PROJECT_HOST_ID,
  REMOTE_HOST_ID_RE,
  type RemoteHostConfig,
  type RemoteHostId,
  type RemoteHostSource,
  type RemoteHostStatus,
  type RemoteHostSummary,
  type TokenStorageMode,
} from '../../shared/remote-hosts.ts'

import type { RemoteHostId } from '../../shared/remote-hosts.ts'

/** Main-process-only decrypted credentials; NEVER expose over Renderer IPC. */
export type RemoteHostCredentials = {
  hostId: RemoteHostId
  name: string
  baseUrl: string
  serverId: string
  token: string
}

export type ParsedPairingUri = {
  baseUrl: string
  token: string
  name: string
}
