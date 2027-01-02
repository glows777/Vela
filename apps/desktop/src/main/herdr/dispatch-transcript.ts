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
import { listHerdrTerminalCommands } from './slash-commands.ts'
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
  const requireTranscript = () => {
    if (!transcriptService) {
      throw new Error('Herdr transcript service is unavailable')
    }
    return transcriptService
  }
  const enrich = (
    state: Awaited<ReturnType<HerdrTranscriptService['getTranscript']>>,
  ) =>
    extras?.intelligenceService
      ? extras.intelligenceService.enrichTranscript(state)
      : state

  switch (req.method) {
    case 'getTranscript': {
      const ts = requireTranscript()
      const watch = req.watch ?? false
      return enrich(
        watch && extras?.watchTranscript
          ? await extras.watchTranscript(sender.id, req.terminal)
          : await ts.getTranscript(req.terminal, watch),
      )
    }
    case 'unwatchTranscript':
      if (!transcriptService) return
      if (extras?.unwatchTranscript) {
        extras.unwatchTranscript(sender.id, req.terminal)
      } else {
        transcriptService.unwatch(req.terminal)
      }
      return
    case 'loadEarlierTranscript':
      return enrich(await requireTranscript().loadEarlier(req.terminal))
    case 'listTranscriptCandidates':
      return requireTranscript().listCandidates(req.terminal)
    case 'bindTranscript':
      return enrich(
        await requireTranscript().bindTranscript(
          req.terminal,
          req.sessionId,
          req.path,
        ),
      )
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
    case 'resolveApproval': {
      const result = await resolveHerdrApproval(client, req.input, {
        ...(transcriptService
          ? {
              readPendingCalls: (address) =>
                readPendingApprovalToolCalls(transcriptService, address),
            }
          : {}),
      })
      if (result.ok) {
        extras?.liveInteractionService?.notifyApprovalResolved(req.input)
      }
      return result
    }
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
      return listHerdrTerminalCommands(
        client,
        req.terminal,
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
    case 'getSkillSuggestions':
      return extras?.intelligenceService
        ? extras.intelligenceService.getSkillSuggestions(req.terminal)
        : {
            terminal: req.terminal,
            sessionKey: '',
            silenced: false,
            quietUntilMs: 0,
            suggestions: [],
          }
    case 'acceptSkillSuggestion':
      return extras?.intelligenceService
        ? extras.intelligenceService.acceptSkillSuggestion(req.terminal, req.id)
        : { ok: false, error: 'Herdr intelligence service is unavailable' }
    case 'dismissSkillSuggestion':
      return extras?.intelligenceService
        ? extras.intelligenceService.dismissSkillSuggestion(
            req.terminal,
            req.id,
          )
        : { ok: false, error: 'Herdr intelligence service is unavailable' }
  }
}
