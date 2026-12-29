/**
 * Core subdomain request dispatcher for Herdr: terminal lifecycle, IO, images,
 * screen reads, local Herdr.app focus, spaces/machines, attach/detach, presence,
 * and settings. Kept strictly free of `electron` imports.
 */

import type { HerdrRunInput, HerdrTerminal } from '../../shared/herdr.ts'
import type { InferContractParamsUnion } from '../../shared/protocol/contract.ts'
import type { HERDR_CORE_METHODS } from '../../shared/protocol/herdr-core-contract.ts'
import { getMainTranslator } from '../i18n.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import { readHerdrAssistantImage } from './assistant-images.ts'
import type { HerdrAttachRegistry, HerdrIpcSender } from './attach-registry.ts'
import { readStyledScreenSnapshot } from './attach-snapshot.ts'
import { readHerdrAttachmentImage } from './attachment-images.ts'
import type { HerdrClient } from './client.ts'
import {
  captureSlashEchoBeforeSend,
  deliverTerminalPrompt,
  validatePutPayload,
} from './commands.ts'
import type { HerdrDispatchExtras } from './dispatch-types.ts'
import type { SeenTracker } from './labels.ts'
import { launchHerdrTerminal } from './launch.ts'
import { dispatchHerdrMachineOrSpaceRequest } from './machine-ipc.ts'
import { openTerminalInHerdr, renameHerdrTerminal } from './open-herdr.ts'
import { DEFAULT_HERDR_SETTINGS } from './preferences.ts'
import { closeMention, shouldCloseMentionForAddress } from './slash-commands.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'

export type HerdrCoreRequest = InferContractParamsUnion<
  typeof HERDR_CORE_METHODS
>

const STOP_KEYS = new Set(['esc', 'escape', 'ctrl+c', 'c-c'])

export async function dispatchHerdrCoreRequest(
  client: HerdrClient,
  seenTracker: SeenTracker<HerdrTerminal>,
  registry: HerdrAttachRegistry,
  sender: HerdrIpcSender,
  req: HerdrCoreRequest,
  transcriptService?: HerdrTranscriptService,
  extras?: HerdrDispatchExtras,
): Promise<unknown> {
  const findTerminal = (address: string) =>
    client.getSnapshot().terminals.find((item) => item.address === address)

  switch (req.method) {
    case 'getSnapshot':
      return client.getSnapshot()
    case 'reconnect':
      client.reconnect()
      return
    case 'run': {
      const settings = extras?.getSettings?.()
      const bypassPermissions =
        req.input.bypassPermissions ??
        settings?.bypassPermissionsByDefault ??
        DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault
      const injectHostContext =
        req.input.injectHostContext ??
        settings?.injectHostContext ??
        DEFAULT_HERDR_SETTINGS.injectHostContext
      const runLaunch =
        extras?.launchTerminal ??
        ((input: HerdrRunInput) =>
          launchHerdrTerminal(client, input, extras?.launchOptions))
      return runLaunch({ ...req.input, bypassPermissions, injectHostContext })
    }
    case 'launchAgent': {
      const intent = req.intent
      const templatePrefix = 'template:'
      const isTemplate = intent.agent.startsWith(templatePrefix)
      const command = isTemplate
        ? intent.agent.slice(templatePrefix.length)
        : intent.agent
      const trimmedMsg = (intent.firstMessage ?? '').trim()
      const adapter =
        isTemplate || command === 'zsh'
          ? undefined
          : getHerdrEngineAdapter(command)
      const argv = isTemplate
        ? trimmedMsg
          ? [command, trimmedMsg]
          : [command]
        : command === 'zsh'
          ? ['zsh']
          : adapter
            ? adapter.buildLaunchArgv(trimmedMsg)
            : trimmedMsg
              ? [command, trimmedMsg]
              : [command]
      const trimmedFolder = intent.folder?.trim()
      const trimmedName = intent.name?.trim()
      const trimmedSpaceId = intent.spaceId?.trim()
      const machine = intent.machine?.trim() || undefined
      const settings = extras?.getSettings?.()
      const bypassPermissions =
        intent.bypassPermissions ??
        settings?.bypassPermissionsByDefault ??
        DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault
      const injectHostContext =
        intent.injectHostContext ??
        settings?.injectHostContext ??
        DEFAULT_HERDR_SETTINGS.injectHostContext
      const runLaunch =
        extras?.launchTerminal ??
        ((input: HerdrRunInput) =>
          launchHerdrTerminal(client, input, extras?.launchOptions))
      return runLaunch({
        argv,
        keep: true,
        ...(machine ? { on: machine } : {}),
        ...(trimmedFolder ? { cwd: trimmedFolder } : {}),
        ...(trimmedName ? { name: trimmedName } : {}),
        ...(trimmedSpaceId && !trimmedSpaceId.startsWith('folder:')
          ? { spaceId: trimmedSpaceId }
          : {}),
        ...(adapter?.capabilities.supportsBypassPermissions
          ? { bypassPermissions }
          : {}),
        ...(adapter ? { injectHostContext } : {}),
        ...(intent.worktree ? { worktree: true } : {}),
        ...(intent.worktreeBaseRef
          ? { worktreeBaseRef: intent.worktreeBaseRef }
          : {}),
      })
    }
    case 'get':
      return client.get(req.terminal)
    case 'kill':
      registry.evictParked(req.terminal)
      extras?.transportRetryService?.cancel(req.terminal)
      extras?.sleepService?.forgetTerminal(req.terminal)
      extras?.snoozeService?.forgetTerminal(req.terminal)
      extras?.disconnectedService?.forgetTerminal(req.terminal)
      transcriptService?.markTerminalClosed(req.terminal)
      return client.kill(req.terminal)
    case 'rm':
      registry.evictParked(req.terminal)
      extras?.transportRetryService?.cancel(req.terminal)
      extras?.sleepService?.forgetTerminal(req.terminal)
      extras?.snoozeService?.forgetTerminal(req.terminal)
      extras?.disconnectedService?.forgetTerminal(req.terminal)
      transcriptService?.markTerminalClosed(req.terminal)
      return client.rm(req.terminal)
    case 'restartTerminal': {
      if (!extras?.permissionService?.restartTerminal) {
        return {
          ok: false,
          code: 'failed' as const,
          message: getMainTranslator()(
            'main.herdr.permission.serviceUnavailable',
          ),
        }
      }
      extras?.transportRetryService?.cancel(req.terminal)
      extras?.snoozeService?.cancelOnManualInput(req.terminal)
      const restarted = await extras.permissionService.restartTerminal(
        req.terminal,
      )
      if (restarted.ok && restarted.terminal.address !== req.terminal) {
        registry.evictParked(req.terminal)
        extras?.sleepService?.forgetTerminal(req.terminal)
        extras?.snoozeService?.forgetTerminal(req.terminal)
        extras?.disconnectedService?.forgetTerminal(req.terminal)
        transcriptService?.markTerminalClosed(req.terminal)
      }
      return restarted
    }
    case 'label':
      return client.label(req.terminal, req.labels)
    case 'rename':
      return renameHerdrTerminal(client, req.terminal, req.title)
    case 'markSeen': {
      const terminal = findTerminal(req.terminal)
      if (terminal) await seenTracker.markSeen(terminal, req.again ?? false)
      return
    }
    case 'markUnread': {
      const terminal = findTerminal(req.terminal)
      if (terminal) await seenTracker.markUnread(terminal)
      return
    }
    case 'setPinned':
      return seenTracker.setPinned(req.terminal, req.pinned)
    case 'send': {
      extras?.transportRetryService?.cancel(req.terminal)
      extras?.snoozeService?.cancelOnManualInput(req.terminal)
      const targetAddress = extras?.sleepService
        ? await extras.sleepService.ensureAwakeForSend(req.terminal)
        : req.terminal
      if (targetAddress !== req.terminal) {
        extras?.transportRetryService?.cancel(targetAddress)
        extras?.snoozeService?.cancelOnManualInput(targetAddress)
      }
      await extras?.rewindService?.snapshotBeforeSend?.(targetAddress)
      const piggyback = extras?.prepareProjectMainSend?.(
        targetAddress,
        req.text,
      )
      const withUpdates = piggyback ? piggyback.wireText : req.text
      const text = shouldCloseMentionForAddress(client, targetAddress)
        ? closeMention(withUpdates)
        : withUpdates
      const preEcho = transcriptService
        ? await captureSlashEchoBeforeSend(client, targetAddress, text)
        : null
      // Gate the final wire text (after wake, piggyback and mention close) so native
      // CLI queue take-back never collides with it and can match what the CLI stores.
      const deliver = () =>
        deliverTerminalPrompt(client, targetAddress, text, {
          sendOpts: req.opts,
        })
      const queue = extras?.queueService
      const result = queue?.withPromptSend
        ? await queue.withPromptSend(targetAddress, text, deliver)
        : await deliver()
      piggyback?.onDelivered()
      if (preEcho) transcriptService?.scheduleSlashEcho(targetAddress, preEcho)
      transcriptService?.notifySent(targetAddress, text)
      return result
    }
    case 'keys': {
      const hasStopKey = req.keys.some((k) => STOP_KEYS.has(k.toLowerCase()))
      if (hasStopKey) {
        extras?.transportRetryService?.cancel(req.terminal)
        return client.keys(req.terminal, req.keys)
      }
      const targetAddress = extras?.sleepService
        ? await extras.sleepService.ensureAwakeForSend(req.terminal)
        : req.terminal
      return client.keys(targetAddress, req.keys)
    }
    case 'interrupt':
      extras?.transportRetryService?.cancel(req.terminal)
      extras?.snoozeService?.cancelOnManualInput(req.terminal)
      extras?.queueService?.pauseOnInterrupt(req.terminal)
      return client.interrupt(req.terminal, req.timeout)
    case 'put': {
      validatePutPayload(req.dataBase64)
      const targetAddress = extras?.sleepService
        ? await extras.sleepService.ensureAwakeForSend(req.terminal)
        : req.terminal
      return client.put(targetAddress, req.name, req.dataBase64)
    }
    case 'readAttachmentImage': {
      if (extras?.attachmentImageReader) {
        return extras.attachmentImageReader.read(
          req.terminal,
          req.path,
          req.thumbnail ? { thumbnail: true } : undefined,
        )
      }
      return readHerdrAttachmentImage(client, req.terminal, req.path, {
        thumbnail: req.thumbnail,
        home: extras?.launchOptions?.home,
        env: extras?.launchOptions?.env,
      })
    }
    case 'readAssistantImage': {
      if (extras?.assistantImageReader) {
        return extras.assistantImageReader.read(
          req.terminal,
          req.path,
          req.thumbnail ? { thumbnail: true } : undefined,
        )
      }
      return readHerdrAssistantImage(client, req.terminal, req.path, {
        thumbnail: req.thumbnail,
        home: extras?.launchOptions?.home,
        env: extras?.launchOptions?.env,
        resolveActiveBinding: transcriptService
          ? (address) => transcriptService.resolveActiveBinding(address)
          : undefined,
      })
    }
    case 'readScreen':
      if (req.styled) {
        return readStyledScreenSnapshot(client, req.terminal)
      }
      return client.readScreen(req.terminal)
    case 'openInHerdr':
      return openTerminalInHerdr(req.terminal)
    case 'renameSpace':
    case 'machineAdd':
    case 'machineRename':
    case 'machineRm':
      return dispatchHerdrMachineOrSpaceRequest(
        client,
        req.method,
        req as unknown as Record<string, unknown>,
        extras?.launchOptions,
      )
    case 'machineConnect':
      return client.machineConnect(req.machine)
    case 'attach':
      return registry.open(client, sender, req.streamId, req.opts)
    case 'detach':
      return registry.close(sender.id, req.streamId)
    case 'setActiveTerminal': {
      if (req.terminal) extras?.sleepService?.touchActivity(req.terminal)
      extras?.setActiveTerminal?.(req.terminal, sender.id)
      return
    }
    case 'setDraftTerminals': {
      extras?.setDraftTerminals?.(req.terminals, sender.id)
      return
    }
    case 'getSettings':
      return extras?.getSettings?.() ?? { ...DEFAULT_HERDR_SETTINGS }
    case 'saveSettings': {
      if (!extras?.saveSettings) {
        return {
          ...DEFAULT_HERDR_SETTINGS,
          ...req.patch,
        }
      }
      return extras.saveSettings(req.patch)
    }
  }
}
