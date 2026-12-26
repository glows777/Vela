/**
 * Electron-free single-core `HostServiceRouter` exports.
 */

export {
  type BridgeDomainHandlers,
  registerBridgeDomain,
  registerHerdrDomain,
  registerUiDomain,
  registerWorkspaceDomain,
  type WorkspaceResolverSource,
} from './domains.ts'
export {
  createHostServiceRouter,
  type HostDomainHandle,
  HostServiceRouter,
} from './router.ts'
