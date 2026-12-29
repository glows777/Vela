/**
 * Pure top-level Herdr request dispatcher delegating vertically to cohesive
 * subdomain handlers (`core`, `transcript`, `model`, `ops-rewind`, `search-perm`,
 * `worktree`). Kept strictly free of `electron` imports so Desktop IPC,
 * `HostServiceRouter`, Mobile Bridge, and Bun unit tests share one code path.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import { parseContractRequest } from '../../shared/protocol/contract.ts'
import {
  type HerdrContractRequest,
  herdrRpcContract,
} from '../../shared/protocol/herdr-contract.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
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
import type { HerdrDispatchExtras } from './dispatch-types.ts'
import {
  dispatchHerdrPermissionRequest,
  dispatchHerdrSearchTranscriptsRequest,
  dispatchHerdrSnoozeRequest,
} from './extras-ipc.ts'
import type { SeenTracker } from './labels.ts'
import { dispatchHerdrModelRequest } from './model-ipc.ts'
import { closeMention } from './slash-commands.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'
import { dispatchHerdrWorktreeRequest } from './worktree-ipc.ts'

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

export async function dispatchValidatedHerdrRequest(
  client: HerdrClient,
  seenTracker: SeenTracker<HerdrTerminal>,
  registry: HerdrAttachRegistry,
  sender: HerdrIpcSender,
  req: HerdrContractRequest,
  transcriptService?: HerdrTranscriptService,
  extras?: HerdrDispatchExtras,
): Promise<unknown> {
  if (
    req.method === 'send' &&
    extras?.queueService?.withPromptSend &&
    !client.getSnapshot().sleeping?.[req.terminal]
  ) {
    return extras.queueService.withPromptSend(req.terminal, req.text, () =>
      dispatchHerdrCoreRequest(
        client,
        seenTracker,
        registry,
        sender,
        req as HerdrCoreRequest,
        transcriptService,
        extras,
      ),
    )
  }
  switch (req.method) {
    case 'getSnapshot':
    case 'reconnect':
    case 'run':
    case 'launchAgent':
    case 'get':
    case 'kill':
    case 'rm':
    case 'label':
    case 'rename':
    case 'markSeen':
    case 'markUnread':
    case 'setPinned':
    case 'send':
    case 'keys':
    case 'interrupt':
    case 'put':
    case 'readAttachmentImage':
    case 'readAssistantImage':
    case 'readScreen':
    case 'openInHerdr':
    case 'renameSpace':
    case 'machineConnect':
    case 'machineAdd':
    case 'machineRename':
    case 'machineRm':
    case 'attach':
    case 'detach':
    case 'setActiveTerminal':
    case 'setDraftTerminals':
    case 'getSettings':
    case 'saveSettings':
      return dispatchHerdrCoreRequest(
        client,
        seenTracker,
        registry,
        sender,
        req as HerdrCoreRequest,
        transcriptService,
        extras,
      )
    case 'getTranscript':
    case 'unwatchTranscript':
    case 'loadEarlierTranscript':
    case 'listTranscriptCandidates':
    case 'bindTranscript':
    case 'getApproval':
    case 'resolveApproval':
    case 'askSideChat':
    case 'cancelSideChat':
    case 'closeSideChat':
    case 'listCommands':
    case 'getReplySuggestions':
    case 'getStepSummaries':
      return dispatchHerdrTranscriptRequest(
        client,
        sender,
        req as HerdrTranscriptRequest,
        transcriptService,
        extras,
      )
    case 'getSubagentTranscript': {
      if (!extras?.subagentTranscriptService) {
        throw new Error('Herdr subagent transcript service is unavailable')
      }
      return extras.subagentTranscriptService.getSubagentTranscript(req.input)
    }
    case 'getModelControl':
    case 'applyModelChange':
      return dispatchHerdrModelRequest(
        extras?.modelControlService,
        req.method,
        req as unknown as Record<string, unknown>,
      )
    case 'resumeTerminal':
    case 'sleepTerminal':
    case 'wakeTerminal':
    case 'reconnectDisconnected':
    case 'enqueueMessage':
    case 'steerMessage':
    case 'sendQueuedNow':
    case 'takeQueuedMessage':
    case 'removeQueuedMessage':
    case 'clearQueue':
    case 'listRewindPoints':
    case 'previewRewind':
    case 'executeRewind':
    case 'rewindForResend':
    case 'branchSession':
    case 'setScheduledSend':
    case 'cancelScheduledSend':
    case 'sendScheduledNow':
    case 'archiveTerminal':
    case 'listArchivedChats':
    case 'getArchivedTranscript':
    case 'loadEarlierArchivedTranscript':
    case 'reopenArchivedChat':
    case 'forgetArchivedChat':
      return dispatchHerdrOpsRewindRequest(
        client,
        req as HerdrOpsRewindRequest,
        transcriptService,
        extras,
      )
    case 'searchTranscripts':
      return dispatchHerdrSearchTranscriptsRequest(
        extras?.transcriptSearchService,
        req as unknown as Record<string, unknown>,
        sender.id,
      )
    case 'getPermissionState':
    case 'setPermissionMode':
      return dispatchHerdrPermissionRequest(
        extras?.permissionService,
        req.method,
        req as unknown as Record<string, unknown>,
      )
    case 'snoozeTerminal':
    case 'resumeSnoozedNow':
    case 'cancelSnooze':
      return dispatchHerdrSnoozeRequest(
        extras?.snoozeService,
        req.method,
        req as unknown as Record<string, unknown>,
      )
    case 'listWorktreeBranches':
    case 'inspectWorktree':
    case 'removeWorktree':
    case 'getWorktreePrStatus':
    case 'lookupWorktreePr':
    case 'checkoutPrWorktree':
      return dispatchHerdrWorktreeRequest(
        extras?.worktreeService,
        req.method,
        req as unknown as Record<string, unknown>,
      )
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
