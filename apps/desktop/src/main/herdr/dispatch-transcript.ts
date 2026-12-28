/**
 * Transcript, approvals, side-chat, and slash-command subdomain dispatcher
 * for Herdr. Kept strictly free of `electron` imports.
 */

import type { InferContractParamsUnion } from '../../shared/protocol/contract.ts'
import type { HERDR_TRANSCRIPT_METHODS } from '../../shared/protocol/herdr-transcript-contract.ts'
import { getMainTranslator } from '../i18n.ts'
import { getHerdrApproval, resolveHerdrApproval } from './approval-service.ts'
import { readPendingApprovalToolCalls } from './approval-subagent-calls.ts'
import type { HerdrIpcSender } from './attach-registry.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrDispatchExtras } from './dispatch-types.ts'
import { dispatchHerdrListCommands } from './slash-commands.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'

export type HerdrTranscriptRequest = InferContractParamsUnion<
  typeof HERDR_TRANSCRIPT_METHODS
>

export async function dispatchHerdrTranscriptRequest(
  client: HerdrClient,
  sender: HerdrIpcSender,
  req: HerdrTranscriptRequest,
  transcriptService?: HerdrTranscriptService,
  extras?: HerdrDispatchExtras,
): Promise<unknown> {
  switch (req.method) {
    case 'getTranscript': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      const watch = req.watch ?? false
      const state =
        watch && extras?.watchTranscript
          ? await extras.watchTranscript(sender.id, req.terminal)
          : await transcriptService.getTranscript(req.terminal, watch)
      return extras?.intelligenceService
        ? extras.intelligenceService.enrichTranscript(state)
        : state
    }
    case 'unwatchTranscript': {
      if (!transcriptService) return
      if (extras?.unwatchTranscript) {
        extras.unwatchTranscript(sender.id, req.terminal)
      } else {
        transcriptService.unwatch(req.terminal)
      }
      return
    }
    case 'loadEarlierTranscript': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      const state = await transcriptService.loadEarlier(req.terminal)
      return extras?.intelligenceService
        ? extras.intelligenceService.enrichTranscript(state)
        : state
    }
    case 'listTranscriptCandidates': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      return transcriptService.listCandidates(req.terminal)
    }
    case 'bindTranscript': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      const state = await transcriptService.bindTranscript(
        req.terminal,
        req.sessionId,
        req.path,
      )
      return extras?.intelligenceService
        ? extras.intelligenceService.enrichTranscript(state)
        : state
    }
    case 'getApproval':
      return getHerdrApproval(client, req.terminal, {
        ...(req.probeUnreported ? { probeUnreported: true } : {}),
        ...(transcriptService
          ? {
              readPendingCalls: (address) =>
                readPendingApprovalToolCalls(transcriptService, address),
            }
          : {}),
      })
    case 'resolveApproval':
      return resolveHerdrApproval(client, req.input, {
        ...(transcriptService
          ? {
              readPendingCalls: (address) =>
                readPendingApprovalToolCalls(transcriptService, address),
            }
          : {}),
      })
    case 'askSideChat': {
      if (!extras?.sideChatService) {
        return {
          ok: false,
          code: 'side_question_failed',
          message: getMainTranslator()(
            'main.herdr.sideChat.serviceUnavailable',
          ),
        }
      }
      return extras.sideChatService.ask(req.input)
    }
    case 'cancelSideChat':
      extras?.sideChatService?.cancel(req.input.requestId)
      return
    case 'closeSideChat':
      await extras?.sideChatService?.close(req.input.thread)
      return
    case 'listCommands':
      return dispatchHerdrListCommands(
        client,
        req as unknown as Record<string, unknown>,
        extras?.slashCommandService,
      )
    case 'getReplySuggestions':
      return extras?.intelligenceService
        ? extras.intelligenceService.getReplySuggestions(req.terminal)
        : { terminal: req.terminal, turnHash: '', chips: [], pending: false }
    case 'getStepSummaries':
      return extras?.intelligenceService
        ? extras.intelligenceService.getStepSummaries(req.terminal, req.keys)
        : { summaries: {}, pending: [] }
  }
}
