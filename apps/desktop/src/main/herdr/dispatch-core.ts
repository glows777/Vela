/**
 * Core subdomain request dispatcher for Herdr: terminal lifecycle, IO, images,
 * screen reads, local Herdr.app focus, spaces/machines, attach/detach, presence,
 * and settings. Kept strictly free of `electron` imports.
 */

import type { HerdrRunInput, HerdrTerminal } from '../../shared/herdr.ts'
import { stripSubagentAnsi } from '../../shared/herdr-subagent-projection.ts'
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
import {
  isConnectedToDefaultHerdrSocket,
  launchHerdrTerminal,
} from './launch.ts'
import {
  openTerminalInHerdr,
  renameHerdrSpace,
  renameHerdrTerminal,
} from './open-herdr.ts'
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
  const lifecycle =
    extras?.terminalLifecycle ??
    extras?.replaceProjectTerminal?.terminalLifecycle
  const forgetTerminal = (
    address: string,
    reason: 'killed' | 'removed' | 'replaced',
    cancelRetry = true,
  ) => {
    if (lifecycle) {
      lifecycle.forgetTerminal(address, { reason, cancelRetry })
      return
    }
    registry.evictParked(address)
    if (cancelRetry) extras?.transportRetryService?.cancel(address)
    extras?.sleepService?.forgetTerminal(address)
    extras?.snoozeService?.forgetTerminal(address)
    extras?.disconnectedService?.forgetTerminal(address)
    transcriptService?.markTerminalClosed(address)
  }
  const launch = (input: HerdrRunInput) =>
    extras?.launchTerminal
      ? extras.launchTerminal(input)
      : launchHerdrTerminal(client, input, extras?.launchOptions)
  const ensureAwake = (terminal: string) =>
    lifecycle
      ? lifecycle.ensureAwakeForSend(terminal)
      : extras?.sleepService
        ? extras.sleepService.ensureAwakeForSend(terminal)
        : Promise.resolve(terminal)
  const cancelPendingInput = (terminal: string) => {
    extras?.transportRetryService?.cancel(terminal)
    extras?.snoozeService?.cancelOnManualInput(terminal)
  }
  const resolveDefaultFlags = (
    bypassPermissions?: boolean,
    injectHostContext?: boolean,
  ) => {
    const settings = extras?.getSettings?.()
    return {
      bypassPermissions:
        bypassPermissions ??
        settings?.bypassPermissionsByDefault ??
        DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault,
      injectHostContext:
        injectHostContext ??
        settings?.injectHostContext ??
        DEFAULT_HERDR_SETTINGS.injectHostContext,
    }
  }

  switch (req.method) {
    case 'getSnapshot':
      return client.getSnapshot()
    case 'reconnect':
      client.reconnect()
      return
    case 'run':
      return launch({
        ...req.input,
        ...resolveDefaultFlags(
          req.input.bypassPermissions,
          req.input.injectHostContext,
        ),
      })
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
      const { bypassPermissions, injectHostContext } = resolveDefaultFlags(
        intent.bypassPermissions,
        intent.injectHostContext,
      )
      return launch({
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
      forgetTerminal(req.terminal, 'killed')
      return client.kill(req.terminal)
    case 'rm':
      forgetTerminal(req.terminal, 'removed')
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
        forgetTerminal(req.terminal, 'replaced', false)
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
      cancelPendingInput(req.terminal)
      const targetAddress = await ensureAwake(req.terminal)
      if (targetAddress !== req.terminal) cancelPendingInput(targetAddress)
      await extras?.rewindService?.snapshotBeforeSend?.(targetAddress)
      const text = shouldCloseMentionForAddress(client, targetAddress)
        ? closeMention(req.text)
        : req.text
      const preEcho = transcriptService
        ? await captureSlashEchoBeforeSend(client, targetAddress, text)
        : null
      // Gate the final wire text (after wake and mention close) so native
      // CLI queue take-back never collides with it and can match what the CLI stores.
      const deliver = () =>
        deliverTerminalPrompt(client, targetAddress, text, {
          sendOpts: req.opts,
        })
      const queue = extras?.queueService
      const result = queue?.withPromptSend
        ? await queue.withPromptSend(targetAddress, text, deliver)
        : await deliver()
      if (preEcho) transcriptService?.scheduleSlashEcho(targetAddress, preEcho)
      transcriptService?.notifySent(targetAddress, text)
      return result
    }
    case 'keys': {
      if (req.keys.some((k) => STOP_KEYS.has(k.toLowerCase()))) {
        extras?.transportRetryService?.cancel(req.terminal)
        return client.keys(req.terminal, req.keys)
      }
      return client.keys(await ensureAwake(req.terminal), req.keys)
    }
    case 'interrupt':
      cancelPendingInput(req.terminal)
      extras?.queueService?.pauseOnInterrupt(req.terminal)
      return client.interrupt(req.terminal, req.timeout)
    case 'put':
      validatePutPayload(req.dataBase64)
      return client.put(
        await ensureAwake(req.terminal),
        req.name,
        req.dataBase64,
      )
    case 'readAttachmentImage':
      return extras?.attachmentImageReader
        ? extras.attachmentImageReader.read(
            req.terminal,
            req.path,
            req.thumbnail ? { thumbnail: true } : undefined,
          )
        : readHerdrAttachmentImage(client, req.terminal, req.path, {
            thumbnail: req.thumbnail,
            home: extras?.launchOptions?.home,
            env: extras?.launchOptions?.env,
          })
    case 'readAssistantImage':
      return extras?.assistantImageReader
        ? extras.assistantImageReader.read(
            req.terminal,
            req.path,
            req.thumbnail ? { thumbnail: true } : undefined,
          )
        : readHerdrAssistantImage(client, req.terminal, req.path, {
            thumbnail: req.thumbnail,
            home: extras?.launchOptions?.home,
            env: extras?.launchOptions?.env,
            resolveActiveBinding: transcriptService
              ? (address) => transcriptService.resolveActiveBinding(address)
              : undefined,
          })
    case 'readScreen': {
      if (req.styled) {
        return readStyledScreenSnapshot(client, req.terminal)
      }
      const res = await client.readScreen(req.terminal)
      return { ...res, plainText: stripSubagentAnsi(res.text) }
    }
    case 'openInHerdr':
      return openTerminalInHerdr(req.terminal)
    case 'machineAdd':
      return client.machineAdd(req.input)
    case 'machineRename':
      return client.machineRename(req.input.machine, req.input.newName)
    case 'machineRm':
      return client.machineRm(req.machine)
    case 'renameSpace': {
      const snapshot = client.getSnapshot()
      if (
        !isConnectedToDefaultHerdrSocket(
          snapshot.socketPath,
          extras?.launchOptions,
        )
      ) {
        throw new Error(
          'Space rename requires Herdr.app connected to the default herdr-core socket.',
        )
      }
      await renameHerdrSpace(
        req.input.spaceId,
        req.input.name,
        extras?.launchOptions,
      )
      return
    }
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
