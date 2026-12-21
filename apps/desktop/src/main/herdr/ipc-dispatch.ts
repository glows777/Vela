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
  HerdrSettings,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { getHerdrApproval, resolveHerdrApproval } from './approval-service.ts'
import {
  type HerdrAssistantImageReader,
  readHerdrAssistantImage,
} from './assistant-images.ts'
import {
  type HerdrAttachmentImageReader,
  readHerdrAttachmentImage,
} from './attachment-images.ts'
import type { HerdrClient } from './client.ts'
import { validatePutPayload } from './commands.ts'
import {
  assertAttachOptions,
  assertAttachPayload,
  assertIdentifier,
  assertIntRange,
  assertOptionalBoolean,
  assertOptionalTimeout,
  assertPutName,
  assertReadAttachmentImageInput,
  assertResolveApprovalInput,
  assertRunInput,
  assertSendOptions,
  assertSettingsPatch,
  assertSideChatAskInput,
  assertSideChatCancelInput,
  assertSideChatCloseInput,
  assertString,
  assertStringRecord,
  assertTerminal,
  MAX_KEY_LENGTH,
  MAX_KEYS_COUNT,
  MAX_LABEL_COUNT,
  MAX_LABEL_KEY_LENGTH,
  MAX_LABEL_VALUE_LENGTH,
  MAX_STREAM_ID_LENGTH,
  MAX_TEXT_LENGTH,
} from './ipc-validate.ts'
import type { SeenTracker } from './labels.ts'
import { type HerdrLaunchOptions, launchHerdrTerminal } from './launch.ts'
import { dispatchHerdrMachineOrSpaceRequest } from './machine-ipc.ts'
import { isRecord } from './model.ts'
import {
  dispatchHerdrModelRequest,
  type HerdrModelServiceLike,
} from './model-ipc.ts'
import { openTerminalInHerdr, renameHerdrTerminal } from './open-herdr.ts'
import { DEFAULT_HERDR_SETTINGS } from './preferences.ts'
import { dispatchHerdrQueueRequest } from './queue-ipc.ts'
import type { HerdrQueueServiceLike } from './queue-service.ts'
import type { HerdrSideChatService } from './side-chat.ts'
import {
  closeMention,
  dispatchHerdrListCommands,
  type HerdrSlashCommandServiceLike,
  shouldCloseMentionForAddress,
} from './slash-commands.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'

export { closeMention }

export type HerdrDispatchExtras = {
  setActiveTerminal?: (terminal: string | null, senderId: number) => void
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
  attachmentImageReader?: HerdrAttachmentImageReader
  assistantImageReader?: HerdrAssistantImageReader
  launchOptions?: HerdrLaunchOptions
}

export type HerdrIpcSender = {
  id: number
  isDestroyed(): boolean
  sendEvent(streamId: string, event: HerdrAttachEvent): void
}

type AttachEntry = {
  senderId: number
  handle: HerdrAttachHandle
}

export class HerdrAttachRegistry {
  private readonly entries = new Map<string, AttachEntry>()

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
    this.entries.set(key, { senderId: sender.id, handle })
    return {
      streamId,
      terminal: handle.terminal,
      automaticInput: handle.automaticInput,
      resizeNotifications: handle.resizeNotifications,
      mode: opts.observe ? 'observe' : 'interactive',
    }
  }

  control(senderId: number, payload: unknown): void {
    if (!isRecord(payload)) return
    const streamId =
      typeof payload.streamId === 'string' ? payload.streamId : ''
    const entry = this.entries.get(`${senderId}:${streamId}`)
    if (!entry) return
    switch (payload.type) {
      case 'write':
        entry.handle.write(
          assertAttachPayload(payload.data),
          payload.automatic === true,
        )
        return
      case 'resize':
        entry.handle.resize(
          assertIntRange(payload.cols, 'cols', 1, 65_535),
          assertIntRange(payload.rows, 'rows', 1, 65_535),
        )
        return
      case 'focus':
        if (typeof payload.focused === 'boolean') {
          entry.handle.focus(payload.focused)
        }
        return
      case 'ack':
        entry.handle.ack(assertIntRange(payload.bytes, 'bytes', 0, 0xffff_ffff))
        return
      default:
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

export async function dispatchHerdrRequest(
  client: HerdrClient,
  seenTracker: SeenTracker<HerdrTerminal>,
  registry: HerdrAttachRegistry,
  sender: HerdrIpcSender,
  request: unknown,
  transcriptService?: HerdrTranscriptService,
  extras?: HerdrDispatchExtras,
): Promise<unknown> {
  if (!isRecord(request) || typeof request.method !== 'string') {
    throw new TypeError('Invalid Herdr IPC request')
  }
  const findTerminal = (address: string) =>
    client.getSnapshot().terminals.find((item) => item.address === address)
  switch (request.method) {
    case 'getSnapshot':
      return client.getSnapshot()
    case 'reconnect':
      client.reconnect()
      return
    case 'run': {
      const input = assertRunInput(request.input)
      const bypassPermissions =
        input.bypassPermissions ??
        extras?.getSettings?.().bypassPermissionsByDefault ??
        DEFAULT_HERDR_SETTINGS.bypassPermissionsByDefault
      return launchHerdrTerminal(
        client,
        { ...input, bypassPermissions },
        extras?.launchOptions,
      )
    }
    case 'get':
      return client.get(assertTerminal(request.terminal))
    case 'kill':
      return client.kill(assertTerminal(request.terminal))
    case 'rm':
      return client.rm(assertTerminal(request.terminal))
    case 'label':
      return client.label(
        assertTerminal(request.terminal),
        assertStringRecord(
          request.labels,
          'labels',
          MAX_LABEL_COUNT,
          MAX_LABEL_KEY_LENGTH,
          MAX_LABEL_VALUE_LENGTH,
        ),
      )
    case 'rename':
      return renameHerdrTerminal(
        client,
        assertTerminal(request.terminal),
        assertString(request.title, 'title', 1024),
      )
    case 'markSeen': {
      const terminal = findTerminal(assertTerminal(request.terminal))
      const again = assertOptionalBoolean(request.again, 'again') ?? false
      if (terminal) await seenTracker.markSeen(terminal, again)
      return
    }
    case 'markUnread': {
      const terminal = findTerminal(assertTerminal(request.terminal))
      if (terminal) await seenTracker.markUnread(terminal)
      return
    }
    case 'setPinned': {
      const address = assertTerminal(request.terminal)
      if (typeof request.pinned !== 'boolean') {
        throw new TypeError('pinned must be a boolean')
      }
      return seenTracker.setPinned(address, request.pinned)
    }
    case 'send': {
      const address = assertTerminal(request.terminal)
      const raw = assertString(request.text, 'text', MAX_TEXT_LENGTH)
      const text = shouldCloseMentionForAddress(client, address)
        ? closeMention(raw)
        : raw
      const opts = assertSendOptions(request.opts)
      const result = await client.send(address, text, opts)
      transcriptService?.notifySent(address)
      return result
    }
    case 'keys': {
      const terminal = assertTerminal(request.terminal)
      if (
        !Array.isArray(request.keys) ||
        request.keys.length === 0 ||
        request.keys.length > MAX_KEYS_COUNT
      ) {
        throw new TypeError('keys must be a non-empty array of key names')
      }
      const keys = request.keys.map((key, i) =>
        assertIdentifier(key, `keys[${i}]`, MAX_KEY_LENGTH),
      )
      return client.keys(terminal, keys)
    }
    case 'interrupt': {
      const address = assertTerminal(request.terminal)
      extras?.queueService?.pauseOnInterrupt(address)
      return client.interrupt(address, assertOptionalTimeout(request.timeout))
    }
    case 'put': {
      const terminal = assertTerminal(request.terminal)
      const name = assertPutName(request.name)
      if (typeof request.dataBase64 !== 'string') {
        throw new TypeError('dataBase64 must be a string')
      }
      validatePutPayload(request.dataBase64)
      return client.put(terminal, name, request.dataBase64)
    }
    case 'readAttachmentImage': {
      const input = assertReadAttachmentImageInput(request)
      if (extras?.attachmentImageReader) {
        return extras.attachmentImageReader.read(
          input.terminal,
          input.path,
          input.thumbnail ? { thumbnail: true } : undefined,
        )
      }
      return readHerdrAttachmentImage(client, input.terminal, input.path, {
        thumbnail: input.thumbnail,
        home: extras?.launchOptions?.home,
        env: extras?.launchOptions?.env,
      })
    }
    case 'readAssistantImage': {
      const input = assertReadAttachmentImageInput(request)
      if (extras?.assistantImageReader) {
        return extras.assistantImageReader.read(
          input.terminal,
          input.path,
          input.thumbnail ? { thumbnail: true } : undefined,
        )
      }
      return readHerdrAssistantImage(client, input.terminal, input.path, {
        thumbnail: input.thumbnail,
        home: extras?.launchOptions?.home,
        env: extras?.launchOptions?.env,
        resolveActiveBinding: transcriptService
          ? (address) => transcriptService.resolveActiveBinding(address)
          : undefined,
      })
    }
    case 'readScreen':
      return client.readScreen(assertTerminal(request.terminal))
    case 'openInHerdr':
      return openTerminalInHerdr(assertTerminal(request.terminal))
    case 'renameSpace':
    case 'machineAdd':
    case 'machineRename':
    case 'machineRm':
      return dispatchHerdrMachineOrSpaceRequest(
        client,
        request.method,
        request,
        extras?.launchOptions,
      )
    case 'machineConnect':
      return client.machineConnect(
        assertIdentifier(request.machine, 'machine', 256),
      )
    case 'attach': {
      const streamId = assertIdentifier(
        request.streamId,
        'streamId',
        MAX_STREAM_ID_LENGTH,
      )
      return registry.open(
        client,
        sender,
        streamId,
        assertAttachOptions(request.opts),
      )
    }
    case 'detach':
      return registry.close(
        sender.id,
        assertIdentifier(request.streamId, 'streamId', MAX_STREAM_ID_LENGTH),
      )
    case 'getTranscript': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      const address = assertTerminal(request.terminal)
      const watch = assertOptionalBoolean(request.watch, 'watch') ?? false
      if (watch && extras?.watchTranscript) {
        return extras.watchTranscript(sender.id, address)
      }
      return transcriptService.getTranscript(address, watch)
    }
    case 'unwatchTranscript': {
      if (!transcriptService) return
      const address = assertTerminal(request.terminal)
      if (extras?.unwatchTranscript) {
        extras.unwatchTranscript(sender.id, address)
      } else {
        transcriptService.unwatch(address)
      }
      return
    }
    case 'loadEarlierTranscript': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      return transcriptService.loadEarlier(assertTerminal(request.terminal))
    }
    case 'listTranscriptCandidates': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      return transcriptService.listCandidates(assertTerminal(request.terminal))
    }
    case 'bindTranscript': {
      if (!transcriptService) {
        throw new Error('Herdr transcript service is unavailable')
      }
      return transcriptService.bindTranscript(
        assertTerminal(request.terminal),
        assertIdentifier(request.sessionId, 'sessionId', 128),
        assertString(request.path, 'path', 4096),
      )
    }
    case 'getApproval':
      return getHerdrApproval(client, assertTerminal(request.terminal))
    case 'resolveApproval':
      return resolveHerdrApproval(
        client,
        assertResolveApprovalInput(request.input),
      )
    case 'setActiveTerminal': {
      const address =
        request.terminal === null ? null : assertTerminal(request.terminal)
      extras?.setActiveTerminal?.(address, sender.id)
      return
    }
    case 'getSettings':
      return extras?.getSettings?.() ?? { ...DEFAULT_HERDR_SETTINGS }
    case 'saveSettings': {
      const patch = assertSettingsPatch(request.patch)
      if (!extras?.saveSettings) {
        return {
          ...DEFAULT_HERDR_SETTINGS,
          ...patch,
        }
      }
      return extras.saveSettings(patch)
    }
    case 'askSideChat': {
      const input = assertSideChatAskInput(request.input)
      if (!extras?.sideChatService) {
        return {
          ok: false,
          code: 'side_question_failed',
          message: 'Herdr side chat service is unavailable.',
        }
      }
      return extras.sideChatService.ask(input)
    }
    case 'cancelSideChat':
      extras?.sideChatService?.cancel(
        assertSideChatCancelInput(request.input).requestId,
      )
      return
    case 'closeSideChat':
      await extras?.sideChatService?.close(
        assertSideChatCloseInput(request.input).thread,
      )
      return
    case 'getModelControl':
    case 'applyModelChange':
      return dispatchHerdrModelRequest(
        extras?.modelControlService,
        request.method,
        request,
      )
    case 'listCommands':
      return dispatchHerdrListCommands(
        client,
        request,
        extras?.slashCommandService,
      )
    case 'enqueueMessage':
    case 'steerMessage':
    case 'sendQueuedNow':
    case 'takeQueuedMessage':
    case 'removeQueuedMessage':
    case 'clearQueue':
      return dispatchHerdrQueueRequest(
        extras?.queueService,
        request.method,
        request,
      )
    default:
      throw new Error(`Unsupported Herdr IPC method: ${request.method}`)
  }
}
