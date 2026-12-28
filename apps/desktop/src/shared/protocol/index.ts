/**
 * Host protocol contract registry used by `HostServiceRouter`,
 * `scripts/generate-host-protocol.ts`, and protocol coverage tests.
 * Imported only by `main/`, `bridge/`, and `scripts/generate-host-protocol.ts`.
 */

import { artifactsRpcContract } from './artifacts-contract.ts'
import { bridgeRpcContract } from './bridge-contract.ts'
import { CANONICAL_PROTOCOL_MODELS } from './canonical-models.ts'
import { herdrRpcContract } from './herdr-contract.ts'
import { integrationsRpcContract } from './integrations-contract.ts'
import { modelsRpcContract } from './models-contract.ts'
import { openArtifactsRpcContract } from './open-artifacts-contract.ts'
import { projectsRpcContract } from './projects-contract.ts'
import { uiRpcContract } from './ui-contract.ts'
import { usageRpcContract } from './usage-contract.ts'
import { workspaceRpcContract } from './workspace-contract.ts'

export const HOST_PROTOCOL_CONTRACTS = {
  bridge: bridgeRpcContract,
  workspace: workspaceRpcContract,
  herdr: herdrRpcContract,
  ui: uiRpcContract,
  integrations: integrationsRpcContract,
  projects: projectsRpcContract,
  usage: usageRpcContract,
  models: modelsRpcContract,
  artifacts: artifactsRpcContract,
  openArtifacts: openArtifactsRpcContract,
} as const

export { CANONICAL_PROTOCOL_MODELS }
