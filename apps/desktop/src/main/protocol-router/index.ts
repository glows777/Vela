/**
 * Electron-free single-core `HostServiceRouter` exports.
 */

export {
  createHeadlessArtifactTextReader,
  registerArtifactsDomain,
} from './artifacts-domain.ts'
export {
  type BridgeDomainHandlers,
  registerBridgeDomain,
  registerHerdrDomain,
  registerUiDomain,
  registerWorkspaceDomain,
  type WorkspaceResolverSource,
} from './domains.ts'
export { registerModelsDomain } from './models-domain.ts'
export { registerOpenArtifactsDomain } from './open-artifacts-domain.ts'
export {
  createHostServiceRouter,
  type HostDomainHandle,
  HostServiceRouter,
} from './router.ts'
