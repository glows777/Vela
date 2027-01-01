/**
 * Operations (resume/sleep/wake), follow-up queue, rewind/branch, scheduled
 * send, and archive subdomain dispatcher for Herdr. Electron-free.
 */

import type { InferContractParamsUnion } from '../../shared/protocol/contract.ts'
import type { HERDR_OPS_REWIND_METHODS } from '../../shared/protocol/herdr-ops-rewind-contract.ts'
import { getMainTranslator } from '../i18n.ts'
import type { HerdrClient } from './client.ts'
import { validatePutPayload } from './commands.ts'
import {
  type HerdrDispatchExtras,
  requireHerdrService,
} from './dispatch-types.ts'
import { resumeHerdrTerminal } from './resume-terminal.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'

export type HerdrOpsRewindRequest = InferContractParamsUnion<
  typeof HERDR_OPS_REWIND_METHODS
>

function validateQueueAttachmentsBase64(
  attachments: ReadonlyArray<{ dataBase64: string }> | undefined,
): void {
  if (!attachments) return
  for (const attachment of attachments)
    validatePutPayload(attachment.dataBase64)
}

export async function dispatchHerdrOpsRewindRequest(
  client: HerdrClient,
  req: HerdrOpsRewindRequest,
  transcriptService?: HerdrTranscriptService,
  extras?: HerdrDispatchExtras,
): Promise<unknown> {
  const lifecycle =
    extras?.terminalLifecycle ??
    extras?.replaceProjectTerminal?.terminalLifecycle
  const wakeForQueue = async (terminal: string): Promise<string> => {
    extras?.transportRetryService?.cancel(terminal)
    extras?.snoozeService?.cancelOnManualInput(terminal)
    if (lifecycle) return lifecycle.ensureAwakeForSend(terminal)
    return extras?.sleepService
      ? extras.sleepService.ensureAwakeForSend(terminal)
      : terminal
  }

  const queue = () => requireHerdrService(extras?.queueService, 'queue')
  const scheduled = () =>
    requireHerdrService(extras?.scheduledSendService, 'scheduled send')
  const archive = () => requireHerdrService(extras?.archiveService, 'archive')
  const wakeInput = async <T extends { terminal: string }>(input: T) => {
    const terminal = await wakeForQueue(input.terminal)
    return terminal === input.terminal ? input : { ...input, terminal }
  }

  switch (req.method) {
    case 'resumeTerminal': {
      if (lifecycle) {
        return resumeHerdrTerminal(client, req.terminal, {
          transcriptService,
          getSettings: extras?.getSettings,
          launchOptions: extras?.launchOptions,
          lifecycle,
        })
      }
      const doResume = () =>
        resumeHerdrTerminal(client, req.terminal, {
          transcriptService,
          getSettings: extras?.getSettings,
          launchOptions: extras?.launchOptions,
          replaceProjectTerminal: extras?.replaceProjectTerminal,
          onRelaunched: extras?.onTerminalRelaunched,
        })
      return extras?.withPtyReclamation
        ? extras.withPtyReclamation(doResume)
        : doResume()
    }
    case 'sleepTerminal':
      if (lifecycle) return lifecycle.sleep(req.terminal, { manual: true })
      return (
        extras?.sleepService?.sleepTerminal(req.terminal, { manual: true }) ?? {
          slept: false,
          reason: 'unavailable',
        }
      )
    case 'wakeTerminal':
      if (lifecycle) return lifecycle.wake(req.terminal)
      return (
        extras?.sleepService?.wakeTerminal(req.terminal) ?? {
          woken: false,
          reason: 'unavailable',
        }
      )
    case 'reconnectDisconnected': {
      if (!extras?.disconnectedService) {
        return { reconnected: false, reason: 'unavailable' }
      }
      const doReconnect = () =>
        extras.disconnectedService!.reconnectDisconnected(req.terminal)
      return extras?.withPtyReclamation
        ? extras.withPtyReclamation(doReconnect)
        : doReconnect()
    }
    case 'enqueueMessage': {
      const svc = queue()
      validateQueueAttachmentsBase64(req.input.attachments)
      return svc.enqueueMessage(await wakeInput(req.input))
    }
    case 'steerMessage': {
      const svc = queue()
      validateQueueAttachmentsBase64(req.input.attachments)
      return svc.steerMessage(await wakeInput(req.input))
    }
    case 'sendQueuedNow':
      return queue().sendQueuedNow(await wakeInput(req.input))
    case 'takeQueuedMessage': {
      const svc = queue()
      return svc.takeQueuedMessageAsync
        ? svc.takeQueuedMessageAsync(req.input)
        : svc.takeQueuedMessage(req.input)
    }
    case 'removeQueuedMessage':
      return queue().removeQueuedMessage(req.input)
    case 'clearQueue':
      queue().clearQueue(req.terminal)
      return
    case 'listRewindPoints':
      return (
        extras?.rewindService?.listRewindPoints(req.terminal) ?? {
          supported: false,
          reason: 'service_unavailable',
          canRestoreConversation: false,
          canRestoreCode: false,
          points: [],
        }
      )
    case 'previewRewind':
      return (
        extras?.rewindService?.previewRewind(req.terminal, req.messageId) ?? {
          available: false,
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          files: [],
          error: getMainTranslator()('main.herdr.rewind.serviceUnavailable'),
        }
      )
    case 'executeRewind':
      return (
        extras?.rewindService?.executeRewind(req.input) ?? {
          ok: false,
          code: 'rewind_failed',
          message: getMainTranslator()('main.herdr.rewind.serviceUnavailable'),
        }
      )
    case 'rewindForResend':
      return (
        extras?.rewindService?.rewindForResend(req.input) ?? {
          ok: false,
          code: 'rewind_failed',
          rewound: false,
          message: getMainTranslator()('main.herdr.rewind.serviceUnavailable'),
        }
      )
    case 'branchSession':
      return (
        extras?.branchService?.branchSession(req.input) ?? {
          ok: false,
          code: 'branch_failed',
          message: getMainTranslator()('main.herdr.branch.serviceUnavailable'),
        }
      )
    case 'setScheduledSend':
      return scheduled().setScheduledSend(req.input)
    case 'cancelScheduledSend':
      return scheduled().cancelScheduledSend(req.terminal)
    case 'sendScheduledNow':
      return scheduled().sendScheduledNow(req.terminal)
    case 'archiveTerminal': {
      const archived = await archive().archiveTerminal(req.terminal)
      if (lifecycle) {
        lifecycle.forgetTerminal(req.terminal, { reason: 'archived' })
      } else {
        transcriptService?.markTerminalClosed(req.terminal)
        extras?.sleepService?.forgetTerminal(req.terminal)
        extras?.snoozeService?.forgetTerminal(req.terminal)
        extras?.disconnectedService?.forgetTerminal(req.terminal)
        extras?.transportRetryService?.cancel(req.terminal)
      }
      return archived
    }
    case 'listArchivedChats':
      return archive().listArchivedChats()
    case 'getArchivedTranscript':
      return archive().getArchivedTranscript(req.archiveId)
    case 'loadEarlierArchivedTranscript':
      return archive().loadEarlierArchivedTranscript(req.archiveId)
    case 'reopenArchivedChat':
      return archive().reopenArchivedChat(req.archiveId)
    case 'forgetArchivedChat':
      return archive().forgetArchivedChat(req.archiveId)
  }
}
