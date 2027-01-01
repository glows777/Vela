/**
 * Pure top-level Herdr request dispatcher delegating vertically to cohesive
 * subdomain handlers (`core`, `transcript`, `ops-rewind`) and thin service
 * forwards (`model`, `search`, `permission`, `snooze`, `worktree`).
 *
 * All request shapes are validated once at the contract boundary via
 * `herdrRpcContract` (shared by `HostServiceRouter`, Desktop IPC, Mobile Bridge,
 * and Bun tests) with zero duplicate per-subdomain Zod re-parsing.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import { parseContractRequest } from '../../shared/protocol/contract.ts'
import {
  type HerdrContractRequest,
  herdrRpcContract,
} from '../../shared/protocol/herdr-contract.ts'
import { HERDR_CORE_METHODS } from '../../shared/protocol/herdr-core-contract.ts'
import { HERDR_OPS_REWIND_METHODS } from '../../shared/protocol/herdr-ops-rewind-contract.ts'
import { HERDR_TRANSCRIPT_METHODS } from '../../shared/protocol/herdr-transcript-contract.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import { getMainTranslator } from '../i18n.ts'
import { HerdrAttachRegistry, type HerdrIpcSender } from './attach-registry.ts'
import type { HerdrClient } from './client.ts'
import {
  dispatchHerdrCoreRequest,
  type HerdrCoreRequest,
} from './dispatch-core.ts'
import {
  dispatchHerdrOpsRewindRequest,
  type HerdrOpsRewindRequest,
} from './dispatch-ops-rewind.ts'
import {
  dispatchHerdrTranscriptRequest,
  type HerdrTranscriptRequest,
} from './dispatch-transcript.ts'
import {
  type HerdrDispatchExtras,
  requireHerdrService,
} from './dispatch-types.ts'
import type { SeenTracker } from './labels.ts'
import { closeMention } from './slash-commands.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'

export {
  closeMention,
  HerdrAttachRegistry,
  type HerdrDispatchExtras,
  type HerdrIpcSender,
}

export function mapHerdrValidationError(error: BridgeRpcError): Error {
  if (error.code === 'invalid_request') {
    if (
      error.message.includes('exceeds ') ||
      error.message.includes('must be >=') ||
      error.message.includes('must be an integer in [') ||
      error.message.includes('must be a non-negative finite number')
    ) {
      return new RangeError(error.message)
    }
    return new TypeError(error.message)
  }
  return error
}

function parseValidatedHerdrRequest(request: unknown): HerdrContractRequest {
  try {
    return parseContractRequest(herdrRpcContract, request)
  } catch (error) {
    if (error instanceof BridgeRpcError) {
      throw mapHerdrValidationError(error)
    }
    throw error
  }
}

type HerdrRemainingRequest = Exclude<
  HerdrContractRequest,
  HerdrCoreRequest | HerdrTranscriptRequest | HerdrOpsRewindRequest
>

export async function dispatchValidatedHerdrRequest(
  client: HerdrClient,
  seenTracker: SeenTracker<HerdrTerminal>,
  registry: HerdrAttachRegistry,
  sender: HerdrIpcSender,
  req: HerdrContractRequest,
  transcriptService?: HerdrTranscriptService,
  extras?: HerdrDispatchExtras,
): Promise<unknown> {
  if (Object.hasOwn(HERDR_CORE_METHODS, req.method)) {
    return dispatchHerdrCoreRequest(
      client,
      seenTracker,
      registry,
      sender,
      req as HerdrCoreRequest,
      transcriptService,
      extras,
    )
  }
  if (Object.hasOwn(HERDR_TRANSCRIPT_METHODS, req.method)) {
    return dispatchHerdrTranscriptRequest(
      client,
      sender,
      req as HerdrTranscriptRequest,
      transcriptService,
      extras,
    )
  }
  if (Object.hasOwn(HERDR_OPS_REWIND_METHODS, req.method)) {
    return dispatchHerdrOpsRewindRequest(
      client,
      req as HerdrOpsRewindRequest,
      transcriptService,
      extras,
    )
  }

  const rest = req as HerdrRemainingRequest
  const snooze = () => requireHerdrService(extras?.snoozeService, 'snooze')
  const worktree = () =>
    requireHerdrService(extras?.worktreeService, 'worktree')
  const permission = () =>
    requireHerdrService(extras?.permissionService, 'permission')
  const liveInteraction = () =>
    requireHerdrService(extras?.liveInteractionService, 'live interaction')
  switch (rest.method) {
    case 'watchInteraction':
      return liveInteraction().watchInteraction(
        sender.id,
        rest.terminal,
        rest.probeUnreported !== undefined
          ? { probeUnreported: rest.probeUnreported }
          : undefined,
      )
    case 'unwatchInteraction':
      extras?.liveInteractionService?.unwatchInteraction(
        sender.id,
        rest.terminal,
      )
      return
    case 'refreshInteraction':
      return liveInteraction().refreshInteraction(rest.terminal)
    case 'watchSubagent':
      return liveInteraction().watchSubagent(sender.id, rest.input)
    case 'unwatchSubagent':
      extras?.liveInteractionService?.unwatchSubagent(
        sender.id,
        rest.terminal,
        rest.subagentId,
      )
      return
    case 'getSubagentTranscript':
      return requireHerdrService(
        extras?.subagentTranscriptService,
        'subagent transcript',
      ).getSubagentTranscript(rest.input)
    case 'getModelControl':
      return extras?.modelControlService
        ? extras.modelControlService.read(rest.terminal, rest.refresh ?? false)
        : null
    case 'applyModelChange':
      return extras?.modelControlService
        ? extras.modelControlService.apply(rest.input)
        : {
            ok: false,
            code: 'failed',
            message: getMainTranslator()('main.herdr.model.serviceUnavailable'),
          }
    case 'searchTranscripts':
      return requireHerdrService(
        extras?.transcriptSearchService,
        'transcript search',
      ).search(rest.input, sender.id)
    case 'getPermissionState':
      return permission().getPermissionState(rest.terminal)
    case 'setPermissionMode':
      return permission().setPermissionMode(rest.input)
    case 'snoozeTerminal':
      return snooze().snoozeTerminal(rest.input)
    case 'resumeSnoozedNow':
      return snooze().resumeSnoozedNow(rest.terminal)
    case 'cancelSnooze':
      return snooze().cancelSnooze(rest.terminal)
    case 'listWorktreeBranches':
      return worktree().listBranches(
        rest.input.machine ?? null,
        rest.input.repoPath,
      )
    case 'inspectWorktree':
      return worktree().inspectWorktree(rest.input)
    case 'removeWorktree':
      return worktree().removeWorktree(rest.input)
    case 'getWorktreePrStatus':
      return worktree().getPrStatus(rest.input)
    case 'lookupWorktreePr':
      return worktree().lookupPr(rest.input)
    case 'checkoutPrWorktree':
      return worktree().checkoutPrWorktree(rest.input)
    default: {
      const _exhaustive: never = rest
      return _exhaustive
    }
  }
}

export async function dispatchHerdrRequest(
  client: HerdrClient,
  seenTracker: SeenTracker<HerdrTerminal>,
  registry: HerdrAttachRegistry,
  sender: HerdrIpcSender,
  request: unknown,
  transcriptService?: HerdrTranscriptService,
  extras?: HerdrDispatchExtras,
): Promise<unknown> {
  const req = parseValidatedHerdrRequest(request)
  return dispatchValidatedHerdrRequest(
    client,
    seenTracker,
    registry,
    sender,
    req,
    transcriptService,
    extras,
  )
}
