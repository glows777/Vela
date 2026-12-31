/**
 * Electron main-process IPC handler for Desktop Artifacts (`window.vela.artifacts`).
 * Restricts IPC invocation strictly to main Desktop frames (rejecting subframes,
 * HUD windows, and artifact popouts) and dispatches through `HostServiceRouter`.
 */

import { BrowserWindow } from 'electron'
import { ARTIFACTS_REQUEST } from '../../shared/artifacts.ts'
import { registerContractIpcHandler } from '../contract-ipc.ts'
import {
  createHostServiceRouter,
  type HostServiceRouter,
  registerArtifactsDomain,
} from '../protocol-router/index.ts'
import type { ArtifactsDispatchDeps } from './dispatch.ts'

export type ArtifactsIpcController = {
  dispose(): void
}

/** Registers the Electron `ipcMain` handler for Artifacts requests on `HostServiceRouter`. */
export function setupArtifactsIpc(
  deps: ArtifactsDispatchDeps,
  options?: { router?: HostServiceRouter },
): ArtifactsIpcController {
  const router = options?.router ?? createHostServiceRouter()
  const artifactsDomain = registerArtifactsDomain(router, deps, {
    replace: true,
  })
  const handler = registerContractIpcHandler({
    channel: ARTIFACTS_REQUEST,
    unauthorizedMessage:
      'Rejected Artifacts IPC request from unauthorized frame',
    onRequest: (sender, request) => {
      const senderWindow = BrowserWindow.fromWebContents(sender) ?? undefined
      return router.dispatch('artifacts', request, {
        caller: 'local-electron-only',
        sender: senderWindow,
      })
    },
  })

  return {
    dispose() {
      handler.dispose()
      artifactsDomain.dispose()
    },
  }
}
