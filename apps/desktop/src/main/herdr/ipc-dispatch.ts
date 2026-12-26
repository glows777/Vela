/**
 * Pure request dispatch and attach-stream registry for `window.vela.herdr`.
 * Kept free of `electron` imports so unit tests can exercise it directly under Bun.
 */

import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrAttachEvent,
  HerdrAttachHandle,
  HerdrAttachInfo,
  HerdrAttachOptions,
  HerdrRunInput,
  HerdrSettings,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { parseContractRequest } from '../../shared/protocol/contract.ts'
import {
  herdrRpcContract,
  validateAttachControlPayload,
} from '../../shared/protocol/herdr-contract.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import { getMainTranslator } from '../i18n.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import { getHerdrApproval, resolveHerdrApproval } from './approval-service.ts'
import { readPendingApprovalToolCalls } from './approval-subagent-calls.ts'
import type { HerdrArchiveServiceLike } from './archive-service.ts'
import {
  type HerdrAssistantImageReader,
  readHerdrAssistantImage,
} from './assistant-images.ts'
import { readStyledScreenSnapshot } from './attach-snapshot.ts'
import {
  type HerdrAttachmentImageReader,
  readHerdrAttachmentImage,
} from './attachment-images.ts'
import type { HerdrBranchServiceLike } from './branch.ts'
import type { HerdrClient } from './client.ts'
import {
  captureSlashEchoBeforeSend,
  deliverTerminalPrompt,
  validatePutPayload,
} from './commands.ts'
import {
  dispatchHerdrArchiveRequest,
  dispatchHerdrPermissionRequest,
  dispatchHerdrScheduledSendRequest,
  dispatchHerdrSearchTranscriptsRequest,
} from './extras-ipc.ts'
import type { SeenTracker } from './labels.ts'
import { type HerdrLaunchOptions, launchHerdrTerminal } from './launch.ts'
import { dispatchHerdrMachineOrSpaceRequest } from './machine-ipc.ts'
import {
  dispatchHerdrModelRequest,
  type HerdrModelServiceLike,
} from './model-ipc.ts'
import { openTerminalInHerdr, renameHerdrTerminal } from './open-herdr.ts'
import type { HerdrPermissionServiceLike } from './permission-service.ts'
import { DEFAULT_HERDR_SETTINGS } from './preferences.ts'
import { dispatchHerdrQueueRequest } from './queue-ipc.ts'
import type { HerdrQueueServiceLike } from './queue-service.ts'
import { resumeHerdrTerminal } from './resume-terminal.ts'
import type { HerdrRewindServiceLike } from './rewind.ts'
import type { HerdrScheduledSendServiceLike } from './scheduled-send.ts'
import type { HerdrSideChatService } from './side-chat.ts'
import {
  closeMention,
  dispatchHerdrListCommands,
  type HerdrSlashCommandServiceLike,
  shouldCloseMentionForAddress,
} from './slash-commands.ts'
import type { HerdrSleepService } from './sleep-service.ts'
import type { HerdrTranscriptSearchServiceLike } from './transcript-search.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'
import type { HerdrTransportRetryService } from './transport-retry.ts'
import {
  dispatchHerdrWorktreeRequest,
  type HerdrWorktreeServiceLike,
} from './worktree-ipc.ts'

export { closeMention }

export type HerdrDispatchExtras = {
  setActiveTerminal?: (terminal: string | null, senderId: number) => void
  setDraftTerminals?: (terminals: string[], senderId: number) => void
  watchTranscript?: (
    senderId: number,
    terminal: string,
  ) => Promise<HerdrTranscriptState<Message>>
  unwatchTranscript?: (senderId: number, terminal: string) => void
  getSettings?: () => HerdrSettings
  saveSettings?: (patch: Partial<HerdrSettings>) => HerdrSettings
  sideChatService?: Pick<HerdrSideChatService, 'ask' | 'cancel' | 'close'>
  modelControlService?: HerdrModelServiceLike
  slashCommandService?: HerdrSlashCommandServiceLike
  queueService?: HerdrQueueServiceLike
  rewindService?: HerdrRewindServiceLike
  branchService?: HerdrBranchServiceLike
  scheduledSendService?: HerdrScheduledSendServiceLike
  archiveService?: HerdrArchiveServiceLike
  transcriptSearchService?: HerdrTranscriptSearchServiceLike
  permissionService?: HerdrPermissionServiceLike
  worktreeService?: HerdrWorktreeServiceLike
  attachmentImageReader?: HerdrAttachmentImageReader
  assistantImageReader?: HerdrAssistantImageReader
  launchOptions?: HerdrLaunchOptions
  sleepService?: Pick<
    HerdrSleepService,
    | 'sleepTerminal'
    | 'wakeTerminal'
    | 'ensureAwakeForSend'
    | 'isSleeping'
    | 'touchActivity'
    | 'forgetTerminal'
  >
  transportRetryService?: Pick<HerdrTransportRetryService, 'cancel'>
  launchTerminal?: (input: HerdrRunInput) => Promise<HerdrTerminal>
  withPtyReclamation?: <T>(action: () => Promise<T>) => Promise<T>
}

const STOP_KEYS = new Set(['esc', 'escape', 'ctrl+c', 'c-c'])

export type HerdrIpcSender = {
  id: number
  isDestroyed(): boolean
  sendEvent(streamId: string, event: HerdrAttachEvent): void
}

type AttachEntry = {
  senderId: number
  terminal: string
  observe: boolean
  handle: HerdrAttachHandle
}

export class HerdrAttachRegistry {
  private readonly entries = new Map<string, AttachEntry>()

  hasActiveAttach(address: string, interactiveOnly = false): boolean {
    for (const entry of this.entries.values()) {
      if (entry.terminal !== address) continue
      if (!interactiveOnly || !entry.observe) return true
    }
    return false
  }

  async open(
    client: HerdrClient,
    sender: HerdrIpcSender,
    streamId: string,
    opts: HerdrAttachOptions,
  ): Promise<HerdrAttachInfo> {
    const key = `${sender.id}:${streamId}`
    if (this.entries.has(key)) {
      throw new Error(`Attach stream ${streamId} is already open`)
    }
    const handle = await client.attach(opts, {
      onData: (data) => {
        if (!sender.isDestroyed()) {
          sender.sendEvent(streamId, { type: 'data', data })
        }
      },
      onResize: (cols, rows) => {
        if (!sender.isDestroyed()) {
          sender.sendEvent(streamId, { type: 'resize', cols, rows })
        }
      },
      onMode: (mode, cols, rows) => {
        if (!sender.isDestroyed()) {
          sender.sendEvent(streamId, { type: 'mode', mode, cols, rows })
        }
      },
      onClose: (reason) => {
        this.entries.delete(key)
        if (!sender.isDestroyed()) {
          sender.sendEvent(streamId, { type: 'closed', reason })
        }
      },
    })
    if (sender.isDestroyed()) {
      await handle.close()
      throw new Error('Renderer closed before attach completed')
    }
    this.entries.set(key, {
      senderId: sender.id,
      terminal: opts.terminal,
      observe: opts.observe === true,
      handle,
    })
    return {
      streamId,
      terminal: handle.terminal,
      automaticInput: handle.automaticInput,
      resizeNotifications: handle.resizeNotifications,
      mode: opts.observe ? 'observe' : 'interactive',
    }
  }

  control(senderId: number, payload: unknown): void {
    const control = validateAttachControlPayload(payload)
    if (!control) return
    const entry = this.entries.get(`${senderId}:${control.streamId}`)
    if (!entry) return
    switch (control.type) {
      case 'write':
        entry.handle.write(control.data, control.automatic)
        return
      case 'resize':
        entry.handle.resize(control.cols, control.rows)
        return
      case 'focus':
        entry.handle.focus(control.focused)
        return
      case 'ack':
        entry.handle.ack(control.bytes)
        return
    }
  }

  async close(senderId: number, streamId: string): Promise<void> {
    const key = `${senderId}:${streamId}`
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    await entry.handle.close()
  }

  closeSender(senderId: number): void {
    for (const [key, entry] of this.entries) {
      if (entry.senderId !== senderId) continue
      this.entries.delete(key)
      void entry.handle.close().catch(() => {})
    }
  }

  closeAll(): void {
    const all = [...this.entries.values()]
    this.entries.clear()
    for (const entry of all) {
      void entry.handle.close().catch(() => {})
    }
  }
}

function parseValidatedHerdrRequest(request: unknown) {
  try {
    return parseContractRequest(herdrRpcContract, request)
  } catch (error) {
    if (error instanceof BridgeRpcError && error.code === 'invalid_request') {
      if (
        error.message.includes('exceeds ') ||
        error.message.includes('must be an integer in [') ||
        error.message.includes('must be a non-negative finite number')
      ) {
        throw new RangeError(error.message)
      }
      throw new TypeError(error.message)
    }
    throw error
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
    case 'resumeTerminal': {
      const doResume = () =>
        resumeHerdrTerminal(client, req.terminal, {
          transcriptService,
          getSettings: extras?.getSettings,
          launchOptions: extras?.launchOptions,
        })
      return extras?.withPtyReclamation
        ? extras.withPtyReclamation(doResume)
        : doResume()
    }
    case 'sleepTerminal':
      return (
        extras?.sleepService?.sleepTerminal(req.terminal, { manual: true }) ?? {
          slept: false,
          reason: 'unavailable',
        }
      )
    case 'wakeTerminal':
      return (
        extras?.sleepService?.wakeTerminal(req.terminal) ?? {
          woken: false,
          reason: 'unavailable',
        }
      )
    case 'get':
      return client.get(req.terminal)
    case 'kill':
      extras?.transportRetryService?.cancel(req.terminal)
      extras?.sleepService?.forgetTerminal(req.terminal)
      transcriptService?.markTerminalClosed(req.terminal)
      return client.kill(req.terminal)
    case 'rm':
      extras?.transportRetryService?.cancel(req.terminal)
      extras?.sleepService?.forgetTerminal(req.terminal)
      transcriptService?.markTerminalClosed(req.terminal)
      return client.rm(req.terminal)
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
      const targetAddress = extras?.sleepService
        ? await extras.sleepService.ensureAwakeForSend(req.terminal)
        : req.terminal
      if (targetAddress !== req.terminal) {
        extras?.transportRetryService?.cancel(targetAddress)
      }
      await extras?.rewindService?.snapshotBeforeSend?.(targetAddress)
      const text = shouldCloseMentionForAddress(client, targetAddress)
        ? closeMention(req.text)
        : req.text
      const preEcho = transcriptService
        ? await captureSlashEchoBeforeSend(client, targetAddress, text)
        : null
      const result = await deliverTerminalPrompt(client, targetAddress, text, {
        sendOpts: req.opts,
      })
      if (preEcho) transcriptService?.scheduleSlashEcho(targetAddress, preEcho)
      transcriptService?.notifySent(targetAddress)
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
    case 'getTranscript': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      const watch = req.watch ?? false
      if (watch && extras?.watchTranscript) {
        return extras.watchTranscript(sender.id, req.terminal)
      }
      return transcriptService.getTranscript(req.terminal, watch)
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
      return transcriptService.loadEarlier(req.terminal)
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
      return transcriptService.bindTranscript(
        req.terminal,
        req.sessionId,
        req.path,
      )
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
    case 'getModelControl':
    case 'applyModelChange':
      return dispatchHerdrModelRequest(
        extras?.modelControlService,
        req.method,
        req as unknown as Record<string, unknown>,
      )
    case 'listCommands':
      return dispatchHerdrListCommands(
        client,
        req as unknown as Record<string, unknown>,
        extras?.slashCommandService,
      )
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
        if (extras?.sleepService) {
          const awakeAddr =
            await extras.sleepService.ensureAwakeForSend(qTerminal)
          if (inputObj && awakeAddr !== qTerminal) {
            return dispatchHerdrQueueRequest(extras?.queueService, req.method, {
              ...rawReq,
              input: { ...inputObj, terminal: awakeAddr },
            })
          }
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
      extras?.sleepService?.forgetTerminal(req.terminal)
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
    case 'listWorktreeBranches':
    case 'inspectWorktree':
    case 'removeWorktree':
    case 'getWorktreePrStatus':
      return dispatchHerdrWorktreeRequest(
        extras?.worktreeService,
        req.method,
        req as unknown as Record<string, unknown>,
      )
  }
}
