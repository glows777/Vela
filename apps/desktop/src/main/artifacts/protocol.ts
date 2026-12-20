/**
 * Electron privileged custom-scheme registration and session handler installer
 * for the `vela-artifact://` isolated preview sandbox.
 */

import { protocol } from 'electron'
import { ARTIFACT_SCHEME } from '../../shared/artifacts.ts'
import {
  type ArtifactProtocolController,
  type ArtifactProtocolOptions,
  type ArtifactProtocolSession,
  createArtifactRequestHandler,
  shouldAllowFrameNavigation,
} from './handler.ts'
import type { ArtifactRegistry } from './registry.ts'
import { createArtifactVendorLoader } from './vendor.ts'
import type { ArtifactWorkspaceProxy } from './workspace-proxy.ts'

export type { ArtifactProtocolController, ArtifactProtocolOptions }
export { shouldAllowFrameNavigation }

/** Registers `vela-artifact://` as a standard secure scheme; MUST run before `app.whenReady()`. */
export function registerArtifactScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: ARTIFACT_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
      },
    },
  ])
}

/** Installs the single-path `vela-artifact://` protocol handler on an Electron session. */
export function installArtifactProtocol(
  targetSession: ArtifactProtocolSession,
  registry: ArtifactRegistry,
  workspaceProxy: ArtifactWorkspaceProxy,
  options?: ArtifactProtocolOptions,
): ArtifactProtocolController {
  const ownedVendorLoader = options?.vendorLoader
    ? undefined
    : createArtifactVendorLoader({ mainDir: options?.mainDir })
  const handler = createArtifactRequestHandler(registry, workspaceProxy, {
    ...options,
    vendorLoader: options?.vendorLoader ?? ownedVendorLoader,
  })
  targetSession.protocol.handle(ARTIFACT_SCHEME, handler)
  let disposed = false
  return {
    dispose() {
      if (disposed) return
      disposed = true
      targetSession.protocol.unhandle(ARTIFACT_SCHEME)
      ownedVendorLoader?.dispose()
    },
  }
}
