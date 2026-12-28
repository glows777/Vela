/**
 * Composed Zod v4 RPC contract for Herdr (`window.vela.herdr`, Bridge `scope: "herdr"`).
 * Assembled vertically from cohesive subdomain contracts (`core`, `transcript`,
 * `model`, `ops-rewind`, `search-perm`, `worktree`) and exported as the single
 * source of truth for request validation, `z.infer` TS types, and Swift codegen.
 */

import { defineRpcContract, type InferContractParamsUnion } from './contract.ts'
import {
  HERDR_CORE_METHODS,
  HERDR_CORE_MODELS,
  validateAttachControlPayload,
} from './herdr-core-contract.ts'
import {
  HERDR_MODEL_METHODS,
  HERDR_MODEL_MODELS,
} from './herdr-model-contract.ts'
import {
  HERDR_OPS_REWIND_METHODS,
  HERDR_OPS_REWIND_MODELS,
} from './herdr-ops-rewind-contract.ts'
import {
  HERDR_SEARCH_PERM_METHODS,
  HERDR_SEARCH_PERM_MODELS,
} from './herdr-search-perm-schemas.ts'
import {
  HERDR_SNOOZE_METHODS,
  HERDR_SNOOZE_MODELS,
} from './herdr-snooze-ongoing-schemas.ts'
import {
  HERDR_SUBAGENT_METHODS,
  HERDR_SUBAGENT_MODELS,
} from './herdr-subagent-schemas.ts'
import {
  HERDR_TRANSCRIPT_METHODS,
  HERDR_TRANSCRIPT_MODELS,
} from './herdr-transcript-contract.ts'
import {
  HERDR_WORKTREE_METHODS,
  HERDR_WORKTREE_MODELS,
} from './herdr-worktree-schemas.ts'
import { HERDR_REQUEST } from './methods.ts'

export { validateAttachControlPayload }

export const herdrRpcContract = defineRpcContract({
  scope: 'herdr',
  channel: HERDR_REQUEST,
  label: 'Herdr IPC',
  methods: {
    ...HERDR_CORE_METHODS,
    ...HERDR_TRANSCRIPT_METHODS,
    ...HERDR_MODEL_METHODS,
    ...HERDR_OPS_REWIND_METHODS,
    ...HERDR_SEARCH_PERM_METHODS,
    ...HERDR_SNOOZE_METHODS,
    ...HERDR_SUBAGENT_METHODS,
    ...HERDR_WORKTREE_METHODS,
  },
  models: {
    ...HERDR_CORE_MODELS,
    ...HERDR_TRANSCRIPT_MODELS,
    ...HERDR_MODEL_MODELS,
    ...HERDR_OPS_REWIND_MODELS,
    ...HERDR_SEARCH_PERM_MODELS,
    ...HERDR_SNOOZE_MODELS,
    ...HERDR_SUBAGENT_MODELS,
    ...HERDR_WORKTREE_MODELS,
  },
})

export type HerdrContractRequest = InferContractParamsUnion<
  typeof herdrRpcContract.methods
>
