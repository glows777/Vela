/**
 * Host protocol contract registry used by `scripts/generate-host-protocol.ts`
 * and protocol verification tests.
 * Imported only by `main/`, `bridge/`, and `scripts/generate-host-protocol.ts`.
 */

import { bridgeRpcContract } from './bridge-contract.ts'
import { CANONICAL_PROTOCOL_MODELS } from './canonical-models.ts'
import { herdrRpcContract } from './herdr-contract.ts'
import { workspaceRpcContract } from './workspace-contract.ts'

export const HOST_PROTOCOL_CONTRACTS = {
  bridge: bridgeRpcContract,
  workspace: workspaceRpcContract,
  herdr: herdrRpcContract,
} as const

export { CANONICAL_PROTOCOL_MODELS }
