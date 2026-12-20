/** Electron main-process wiring for `window.vela.herdr`. */

import type { StreamDeltaEvent } from '@glows777/vela'
import {
  BrowserWindow,
  type IpcMainEvent,
  ipcMain,
  Notification,
  nativeImage,
  type WebContents,
} from 'electron'
import type { Message } from '../../shared/bridge.ts'
import {
  HERDR_ATTACH_CONTROL,
  HERDR_ATTACH_EVENT,
  HERDR_LIVE_PREVIEW,
  HERDR_NAVIGATE_TERMINAL,
  HERDR_REQUEST,
  HERDR_SNAPSHOT,
  HERDR_TRANSCRIPT_UPDATE,
  type HerdrLivePreview,
  type HerdrModelChoice,
  type HerdrSettings,
  type HerdrSnapshot,
  type HerdrTerminal,
  type HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { createHerdrAttachmentImageReader } from './attachment-images.ts'
import type { LocalVelaCandidatesLister } from './binding.ts'
import { HerdrClient, type HerdrClientOptions } from './client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrDispatchExtras,
  type HerdrIpcSender,
} from './ipc-dispatch.ts'
import { SeenTracker } from './labels.ts'
import { HerdrModelControlService } from './model-service.ts'
import { HerdrNotificationController } from './notifications.ts'
import { loadHerdrSettings, saveHerdrSettings } from './preferences.ts'
import {
  HerdrSessionTitleService,
  type VelaSessionTitleFetcher,
} from './session-titles.ts'
import { HerdrSideChatService } from './side-chat.ts'
import { formatVelaTranscriptSummary } from './side-chat-vela.ts'
import { HerdrSlashCommandService } from './slash-commands.ts'
import {
  HerdrTranscriptService,
  type VelaMessagesFetcher,
} from './transcript-service.ts'

export type HerdrIpcController = {
  readonly client: HerdrClient
  notifyWindowVisibility(anyVisible: boolean): void
  notifyVelaSessionChanged(sessionId: string): void
  notifyVelaStreamDelta(delta: StreamDeltaEvent): void
  dispose(): void
}

function wrapSender(contents: WebContents): HerdrIpcSender {
  return {
    id: contents.id,
    isDestroyed: () => contents.isDestroyed(),
    sendEvent: (streamId, event) => {
      contents.send(HERDR_ATTACH_EVENT, streamId, event)
    },
  }
}

export function setupHerdrIpc(
  options?: HerdrClientOptions,
  extras?: {
    fetchVelaMessages?: VelaMessagesFetcher
    fetchVelaSessionTitle?: VelaSessionTitleFetcher
    listVelaCandidates?: LocalVelaCandidatesLister
    listLocalVelaModels?: () => Promise<HerdrModelChoice[]>
    deleteLocalVelaSideSession?: (
      id: string,
      parentSessionId: string,
    ) => Promise<boolean>
    velaAgentDir?: string
    userDataDir?: string
    onShowWindow?: () => BrowserWindow | undefined
    isNotificationsMuted?: () => boolean
  },
): HerdrIpcController {
  const client = new HerdrClient(options)
  const seenTracker = new SeenTracker<HerdrTerminal>((terminal, labels) =>
    client.label(terminal, labels),
  )
  const registry = new HerdrAttachRegistry()
  const sessionTitleService = new HerdrSessionTitleService({
    client,
    fetchVelaSessionTitle: extras?.fetchVelaSessionTitle,
    homeDir: options?.home,
  })
  const transcriptService = new HerdrTranscriptService({
    client,
    fetchVelaMessages: extras?.fetchVelaMessages,
    listLocalVelaCandidates: extras?.listVelaCandidates,
    onBindingResolved: (terminal, binding) => {
      sessionTitleService.notifyBinding(terminal, binding)
    },
    getSessionTitle: (address) => sessionTitleService.getTitle(address),
  })
  const sideChatService = new HerdrSideChatService({
    client,
    resolveActiveBinding: (address) =>
      transcriptService.resolveActiveBinding(address),
    velaAgentDir: extras?.velaAgentDir,
    deleteLocalVelaSideSession: extras?.deleteLocalVelaSideSession,
    readTranscriptSummary: async (address) => {
      const state = await transcriptService.getTranscript(address, false, false)
      return formatVelaTranscriptSummary(state.messages)
    },
    userDataDir: extras?.userDataDir,
  })
  const slashCommandService = new HerdrSlashCommandService({
    homeDir: options?.home,
  })
  const attachmentImageReader = createHerdrAttachmentImageReader({
    client,
    home: options?.home,
    env: options?.env,
    resizeImage: (bytes, maxEdge) => {
      const image = nativeImage.createFromBuffer(bytes)
      if (image.isEmpty()) return undefined
      const { width, height } = image.getSize()
      if (width <= 0 || height <= 0) return undefined
      return image
        .resize(width >= height ? { width: maxEdge } : { height: maxEdge })
        .toDataURL()
    },
  })
  const modelControlService = new HerdrModelControlService({
    client,
    catalogOptions: {
      listLocalVelaModels: extras?.listLocalVelaModels,
    },
    readTranscriptMeta: async (address, opts) => {
      const state = await transcriptService.getTranscript(
        address,
        false,
        opts?.fresh ?? false,
      )
      return {
        model: state.model,
        effort: state.effort,
        permissionMode: state.permissionMode,
      }
    },
  })
  void sideChatService.sweepStale('local').catch(() => {})
  let settings: HerdrSettings = loadHerdrSettings(extras?.userDataDir)
  const sendNavigateTerminal = (address: string) => {
    const win = extras?.onShowWindow?.()
    if (win && !win.isDestroyed()) {
      const deliver = () => {
        if (!win.isDestroyed()) {
          win.webContents.send(HERDR_NAVIGATE_TERMINAL, address)
        }
      }
      if (win.webContents.isLoading()) {
        win.webContents.once('did-finish-load', deliver)
      } else {
        deliver()
      }
      return
    }
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) {
        window.webContents.send(HERDR_NAVIGATE_TERMINAL, address)
      }
    }
  }
  const notificationController = new HerdrNotificationController({
    present: (payload, { onClick, onClose }) => {
      if (!Notification.isSupported()) return undefined
      const notification = new Notification({
        title: payload.title,
        body: payload.body,
        silent: payload.silent,
      })
      notification.once('close', onClose)
      notification.once('click', onClick)
      notification.show()
      return () => {
        notification.close()
      }
    },
    onNavigateTerminal: sendNavigateTerminal,
    isWindowFocused: () =>
      BrowserWindow.getAllWindows().some(
        (window) => !window.isDestroyed() && window.isFocused(),
      ),
    isMuted: () => extras?.isNotificationsMuted?.() === true,
    isDedupEnabled: () => settings.suppressWhenHerdrFrontmost,
    getSettings: () => settings,
  })
  const dispatchExtras: HerdrDispatchExtras = {
    setActiveTerminal: (address) => {
      notificationController.setActiveTerminal(address)
    },
    getSettings: () => settings,
    saveSettings: (patch) => {
      settings = saveHerdrSettings(patch, extras?.userDataDir)
      return settings
    },
    sideChatService,
    modelControlService,
    slashCommandService,
    attachmentImageReader,
    launchOptions: {
      home: options?.home,
      env: options?.env,
    },
  }
  const hookedSenders = new Set<number>()
  let knownAddresses = new Set<string>()
  let paused = false
  let disposed = false

  const hookSender = (contents: WebContents) => {
    if (hookedSenders.has(contents.id)) return
    hookedSenders.add(contents.id)
    const id = contents.id
    const cleanup = () => {
      registry.closeSender(id)
      transcriptService.unwatchAll()
      notificationController.setActiveTerminal(null)
    }
    contents.once('destroyed', () => {
      hookedSenders.delete(id)
      cleanup()
    })
    contents.on('render-process-gone', cleanup)
    contents.on(
      'did-start-navigation',
      (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) cleanup()
      },
    )
  }

  const broadcast = (snapshot: HerdrSnapshot) => {
    if (disposed || paused) return
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && window.isVisible()) {
        window.webContents.send(HERDR_SNAPSHOT, snapshot)
      }
    }
  }

  const broadcastTranscript = (state: HerdrTranscriptState<Message>) => {
    if (disposed || paused) return
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && window.isVisible()) {
        window.webContents.send(HERDR_TRANSCRIPT_UPDATE, state)
      }
    }
  }

  const broadcastLivePreview = (preview: HerdrLivePreview) => {
    if (disposed || paused) return
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && window.isVisible()) {
        window.webContents.send(HERDR_LIVE_PREVIEW, preview)
      }
    }
  }

  const unsubscribeTranscript = transcriptService.onUpdate(broadcastTranscript)
  const unsubscribeLivePreview =
    transcriptService.onLivePreview(broadcastLivePreview)

  let lastConnection = client.getSnapshot().connection
  if (lastConnection === 'connected') {
    void sideChatService.sweepStale('remote').catch(() => {})
  }
  const unsubscribe = client.subscribe((snapshot) => {
    const prevConnection = lastConnection
    lastConnection = snapshot.connection
    if (snapshot.connection === 'connected' && prevConnection !== 'connected') {
      void sideChatService.sweepStale('remote').catch(() => {})
    }
    const nextAddresses = new Set<string>()
    for (const terminal of snapshot.terminals) {
      nextAddresses.add(terminal.address)
      seenTracker.observe(terminal)
    }
    for (const address of knownAddresses) {
      if (!nextAddresses.has(address)) seenTracker.forget(address)
    }
    knownAddresses = nextAddresses
    sessionTitleService.observeSnapshot(snapshot)
    notificationController.observeSnapshot(snapshot)
    broadcast(snapshot)
  })

  const isMainFrameSender = (
    sender: WebContents,
    senderFrame: WebContents['mainFrame'] | null,
  ): boolean =>
    Boolean(BrowserWindow.fromWebContents(sender)) &&
    senderFrame === sender.mainFrame

  ipcMain.handle(HERDR_REQUEST, (event, request: unknown) => {
    if (!isMainFrameSender(event.sender, event.senderFrame)) {
      throw new Error('Rejected Herdr IPC request from unauthorized frame')
    }
    hookSender(event.sender)
    return dispatchHerdrRequest(
      client,
      seenTracker,
      registry,
      wrapSender(event.sender),
      request,
      transcriptService,
      dispatchExtras,
    )
  })

  const onControl = (event: IpcMainEvent, payload: unknown) => {
    if (!isMainFrameSender(event.sender, event.senderFrame)) return
    try {
      registry.control(event.sender.id, payload)
    } catch (error) {
      console.error('Ignored invalid Herdr attach control payload:', error)
    }
  }
  ipcMain.on(HERDR_ATTACH_CONTROL, onControl)

  client.start()

  return {
    client,
    notifyWindowVisibility(anyVisible: boolean) {
      if (disposed) return
      if (!anyVisible) {
        paused = true
        transcriptService.setPaused(true)
        sessionTitleService.setPaused(true)
        notificationController.setActiveTerminal(null)
        return
      }
      const wasPaused = paused
      paused = false
      if (wasPaused) {
        transcriptService.setPaused(false)
        sessionTitleService.setPaused(false)
      }
      const snap = client.getSnapshot()
      if (
        wasPaused &&
        snap.connection !== 'connected' &&
        snap.connection !== 'disabled'
      ) {
        client.reconnect()
      }
      broadcast(snap)
    },
    notifyVelaSessionChanged(sessionId: string) {
      if (disposed) return
      transcriptService.notifyVelaSessionChanged(sessionId)
    },
    notifyVelaStreamDelta(delta: StreamDeltaEvent) {
      if (disposed) return
      transcriptService.notifyVelaStreamDelta(delta)
    },
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribe()
      unsubscribeTranscript()
      unsubscribeLivePreview()
      notificationController.dispose()
      modelControlService.dispose()
      slashCommandService.clear()
      attachmentImageReader.clear()
      sideChatService.dispose()
      sessionTitleService.dispose()
      transcriptService.dispose()
      registry.closeAll()
      ipcMain.removeHandler(HERDR_REQUEST)
      ipcMain.removeListener(HERDR_ATTACH_CONTROL, onControl)
      client.stop()
    },
  }
}
