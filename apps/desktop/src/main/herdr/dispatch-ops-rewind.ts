/**
 * Operations (resume/sleep/wake), follow-up queue, rewind/branch, scheduled
 * send, and archive subdomain dispatcher for Herdr. Electron-free.
 */

import type { InferContractParamsUnion } from '../../shared/protocol/contract.ts'
import type { HERDR_OPS_REWIND_METHODS } from '../../shared/protocol/herdr-ops-rewind-contract.ts'
import { getMainTranslator } from '../i18n.ts'
import type { HerdrClient } from './client.ts'
import type { HerdrDispatchExtras } from './dispatch-types.ts'
import {
  dispatchHerdrArchiveRequest,
  dispatchHerdrScheduledSendRequest,
} from './extras-ipc.ts'
import { dispatchHerdrQueueRequest } from './queue-ipc.ts'
import { resumeHerdrTerminal } from './resume-terminal.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'

export type HerdrOpsRewindRequest = InferContractParamsUnion<
  typeof HERDR_OPS_REWIND_METHODS
>

export async function dispatchHerdrOpsRewindRequest(
  client: HerdrClient,
  req: HerdrOpsRewindRequest,
  transcriptService?: HerdrTranscriptService,
  extras?: HerdrDispatchExtras,
): Promise<unknown> {
  const lifecycle = extras?.replaceProjectTerminal?.terminalLifecycle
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
      if (lifecycle) {
        return lifecycle.sleep(req.terminal, { manual: true })
      }
      return (
        extras?.sleepService?.sleepTerminal(req.terminal, { manual: true }) ?? {
          slept: false,
          reason: 'unavailable',
        }
      )
    case 'wakeTerminal':
      if (lifecycle) {
        return lifecycle.wake(req.terminal)
      }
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
    case 'enqueueMessage':
    case 'steerMessage':
    case 'sendQueuedNow':
    case 'takeQueuedMessage':
    case 'removeQueuedMessage':
    case 'clearQueue': {
      const rawReq = req as unknown as Record<string, unknown>
      const inputObj =
        typeof rawReq.input === 'object' && rawReq.input !== null
          ? (rawReq.input as Record<string, unknown>)
          : null
      const qTerminal =
        typeof inputObj?.terminal === 'string'
          ? inputObj.terminal
          : typeof rawReq.terminal === 'string'
            ? rawReq.terminal
            : null
      if (
        qTerminal &&
        (req.method === 'enqueueMessage' ||
          req.method === 'steerMessage' ||
          req.method === 'sendQueuedNow')
      ) {
        extras?.transportRetryService?.cancel(qTerminal)
        extras?.snoozeService?.cancelOnManualInput(qTerminal)
        const awakeAddr = lifecycle
          ? await lifecycle.ensureAwakeForSend(qTerminal)
          : extras?.sleepService
            ? await extras.sleepService.ensureAwakeForSend(qTerminal)
            : qTerminal
        if (inputObj && awakeAddr !== qTerminal) {
          return dispatchHerdrQueueRequest(extras?.queueService, req.method, {
            ...rawReq,
            input: { ...inputObj, terminal: awakeAddr },
          })
        }
      }
      return dispatchHerdrQueueRequest(extras?.queueService, req.method, rawReq)
    }
    case 'listRewindPoints':
      if (!extras?.rewindService) {
        return {
          supported: false,
          reason: 'service_unavailable',
          canRestoreConversation: false,
          canRestoreCode: false,
          points: [],
        }
      }
      return extras.rewindService.listRewindPoints(req.terminal)
    case 'previewRewind':
      if (!extras?.rewindService) {
        return {
          available: false,
          filesChanged: 0,
          insertions: 0,
          deletions: 0,
          files: [],
          error: getMainTranslator()('main.herdr.rewind.serviceUnavailable'),
        }
      }
      return extras.rewindService.previewRewind(req.terminal, req.messageId)
    case 'executeRewind':
      if (!extras?.rewindService) {
        return {
          ok: false,
          code: 'rewind_failed',
          message: getMainTranslator()('main.herdr.rewind.serviceUnavailable'),
        }
      }
      return extras.rewindService.executeRewind(req.input)
    case 'rewindForResend':
      if (!extras?.rewindService) {
        return {
          ok: false,
          code: 'rewind_failed',
          rewound: false,
          message: getMainTranslator()('main.herdr.rewind.serviceUnavailable'),
        }
      }
      return extras.rewindService.rewindForResend(req.input)
    case 'branchSession':
      if (!extras?.branchService) {
        return {
          ok: false,
          code: 'branch_failed',
          message: getMainTranslator()('main.herdr.branch.serviceUnavailable'),
        }
      }
      return extras.branchService.branchSession(req.input)
    case 'setScheduledSend':
    case 'cancelScheduledSend':
    case 'sendScheduledNow':
      return dispatchHerdrScheduledSendRequest(
        extras?.scheduledSendService,
        req.method,
        req as unknown as Record<string, unknown>,
      )
    case 'archiveTerminal': {
      const archived = await dispatchHerdrArchiveRequest(
        extras?.archiveService,
        req.method,
        req as unknown as Record<string, unknown>,
      )
      transcriptService?.markTerminalClosed(req.terminal)
      if (lifecycle) lifecycle.forgetTerminal(req.terminal)
      else extras?.sleepService?.forgetTerminal(req.terminal)
      extras?.snoozeService?.forgetTerminal(req.terminal)
      extras?.disconnectedService?.forgetTerminal(req.terminal)
      extras?.transportRetryService?.cancel(req.terminal)
      return archived
    }
    case 'listArchivedChats':
    case 'getArchivedTranscript':
    case 'loadEarlierArchivedTranscript':
    case 'reopenArchivedChat':
    case 'forgetArchivedChat':
      return dispatchHerdrArchiveRequest(
        extras?.archiveService,
        req.method,
        req as unknown as Record<string, unknown>,
      )
  }
}
