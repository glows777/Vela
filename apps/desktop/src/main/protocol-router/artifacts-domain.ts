/**
 * Electron-free `artifacts` domain registration helper for `HostServiceRouter`.
 *
 * Mounts pure host registry & workspace text-read operations (`exposure: 'bridge'`)
 * alongside Electron-only popout/native-dialog chrome (`exposure: 'local-electron-only'`)
 * enforced by `HostServiceRouter` before handler dispatch.
 */

import { isTextReadableArtifactMime } from '../../shared/artifacts.ts'
import { artifactsRpcContract } from '../../shared/protocol/artifacts-contract.ts'
import {
  type ArtifactsDispatchDeps,
  dispatchArtifactsRequest,
} from '../artifacts/dispatch.ts'
import {
  type ArtifactRegistry,
  isInternalPopoutHostEntry,
} from '../artifacts/registry.ts'
import type { ArtifactWorkspaceProxy } from '../artifacts/workspace-proxy.ts'
import type { HostDomainHandle, HostServiceRouter } from './router.ts'

/**
 * Electron-free `readText` implementation backed directly by `ArtifactRegistry`
 * and `ArtifactWorkspaceProxy` (used by headless Host Bridge / Sidecar hosts).
 */
export function createHeadlessArtifactTextReader(
  registry: ArtifactRegistry,
  workspaceProxy: ArtifactWorkspaceProxy,
): (token: string) => Promise<string> {
  return async (token: string): Promise<string> => {
    const entry = registry.peek(token)
    if (!entry) {
      throw new Error(`Unknown artifact token: ${token}`)
    }
    if (entry.mode === 'mcp-app') {
      throw new Error('MCP App artifacts cannot be read as text')
    }
    if (isInternalPopoutHostEntry(entry)) {
      throw new Error('Internal pop-out host shells cannot be read as text')
    }
    if (!isTextReadableArtifactMime(entry.mime)) {
      throw new TypeError(
        `Artifact MIME type ${entry.mime} is not readable as text`,
      )
    }
    const bytes =
      entry.mode === 'inline'
        ? entry.bytes
        : (
            await workspaceProxy.readAsset(entry.target, entry.entryPath, {
              mimeOverride: entry.mimeOverride,
            })
          ).bytes
    return Buffer.from(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    ).toString('utf8')
  }
}

export function registerArtifactsDomain(
  router: HostServiceRouter,
  deps: ArtifactsDispatchDeps,
  options?: { replace?: boolean },
): HostDomainHandle {
  return router.registerDomain(
    {
      contract: artifactsRpcContract,
      mapValidationError: (error) =>
        error.code === 'invalid_request' ? new TypeError(error.message) : error,
      handler: (req, ctx) =>
        dispatchArtifactsRequest(req, deps, { senderWindow: ctx.sender }),
    },
    options,
  )
}
