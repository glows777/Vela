/**
 * Main-process bundle wiring Artifacts, Intelligent UI, Open Artifacts, MCP Apps,
 * and Integrations IPC controllers so `src/main/index.ts` stays concise.
 */

import type { DesktopPreferences } from '../../shared/bridge.ts'
import type { HerdrIpcController } from '../herdr/ipc.ts'
import { setupIntegrationsIpc } from '../integrations/ipc.ts'
import { setupIntelligentUiIpc } from '../intelligent-ui/ipc.ts'
import type { IntelligentUiPool } from '../intelligent-ui/pool.ts'
import { loadPreferences } from '../preferences.ts'
import type { WorkspaceResolverDeps } from '../workspace-inspector/resolve.ts'
import { setupArtifactsIpc } from './ipc.ts'
import { setupMcpAppsIpc } from './mcp-apps-ipc.ts'
import { setupOpenArtifactsIpc } from './open-artifacts-ipc.ts'
import {
  type ArtifactPopoutController,
  createArtifactPopoutController,
} from './popout.ts'
import type { ArtifactRegistry } from './registry.ts'
import type { ArtifactWorkspaceProxy } from './workspace-proxy.ts'

export type DesktopArtifactBundle = {
  readonly popout: ArtifactPopoutController
  isAllowedEmbedFrameNavigation(
    url: string,
    context?: {
      isInitiatedByMainFrame?: boolean
      frameUrl?: string | null
      initiatorUrl?: string | null
      parentFrameUrl?: string | null
    },
  ): boolean
  updateTheme(saved: DesktopPreferences): void
  dispose(): Promise<void>
}

export function setupDesktopArtifactBundle(options: {
  mainDir: string
  agentDir: string
  userDataDir: string
  registry: ArtifactRegistry
  workspaceProxy: ArtifactWorkspaceProxy
  getWorkspaceResolver: () => WorkspaceResolverDeps
  herdrController: HerdrIpcController
  intelligentUiPool: IntelligentUiPool
}): DesktopArtifactBundle {
  const {
    mainDir,
    agentDir,
    userDataDir,
    registry,
    workspaceProxy,
    getWorkspaceResolver,
    herdrController,
    intelligentUiPool,
  } = options

  const openArtifactsController = setupOpenArtifactsIpc({
    initialAppearance: loadPreferences(userDataDir),
    getHerdrClient: () => herdrController.client,
    router: herdrController.router,
  })

  const popout = createArtifactPopoutController({
    registry,
    workspaceProxy,
    getThemeAppearance: () => loadPreferences(userDataDir),
    allowOpenArtifactsSubframe: (url, context) =>
      openArtifactsController.client.isAllowedEmbedFrameNavigation(
        url,
        context ?? {},
      ),
  })

  const artifactsIpcController = setupArtifactsIpc(
    {
      registry,
      getWorkspaceResolver,
      getOpenArtifactsOrigin: () => openArtifactsController.getActiveOrigin(),
      openPopout: (handle, title) => popout.open(handle, title),
      openPopoutUrl: (input) => popout.openUrl(input),
      openMcpAppPopout: (input) => popout.openMcpApp(input),
      closePopoutByToken: (token) => popout.closeByToken(token),
      closePopoutByScope: (scope) => popout.closeByScope(scope),
      openInBrowser: (token) => popout.openInBrowser(token),
      readText: (token) => popout.readText(token),
      saveFile: (input, context) => popout.saveFile(input, context),
      copyImage: (input) => popout.copyImage(input),
    },
    { router: herdrController.router },
  )

  const intelligentUiController = setupIntelligentUiIpc({
    mainDir,
    pool: intelligentUiPool,
    router: herdrController.router,
  })
  const mcpAppsIpcController = setupMcpAppsIpc({
    registry,
    getAgentDir: () => agentDir,
  })
  const integrationsController = setupIntegrationsIpc({
    velaAgentDir: agentDir,
    userDataDir,
    openArtifactsAgents: openArtifactsController.agentManager,
    openArtifactsRuntimeVersion: openArtifactsController.runtimeVersion,
    router: herdrController.router,
  })

  return {
    popout,
    isAllowedEmbedFrameNavigation: (url, context) =>
      openArtifactsController.client.isAllowedEmbedFrameNavigation(url, {
        isInitiatedByMainFrame: context?.isInitiatedByMainFrame ?? false,
        frameUrl: context?.frameUrl,
        initiatorUrl: context?.initiatorUrl,
        parentFrameUrl: context?.parentFrameUrl,
      }),
    updateTheme: (saved) => openArtifactsController.updateTheme(saved),
    async dispose() {
      integrationsController.dispose()
      await mcpAppsIpcController.dispose()
      await openArtifactsController.dispose()
      await intelligentUiController.dispose()
      artifactsIpcController.dispose()
      popout.dispose()
    },
  }
}
