/** Electron main-process wiring for `window.vela.herdr`. */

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
  HERDR_HOST_CONTEXT_HOOK,
  HERDR_LIVE_PREVIEW,
  HERDR_NAVIGATE_TERMINAL,
  HERDR_REPLY_SUGGESTIONS,
  HERDR_REQUEST,
  HERDR_SNAPSHOT_DELTA,
  HERDR_STEP_SUMMARY,
  HERDR_TRANSCRIPT_UPDATE,
  type HerdrLivePreview,
  type HerdrReplySuggestionsState,
  type HerdrSnapshot,
  type HerdrStepSummaryUpdate,
  type HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { createSnapshotDeltaSender } from '../../shared/herdr-snapshot-delta.ts'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import {
  isAuthorizedMainFrameSender,
  registerContractIpcHandler,
} from '../contract-ipc.ts'
import type { DesktopAlertPresenter } from '../notification-hud.ts'
import { filterMainWindows } from '../notification-hud-model.ts'
import {
  createHostServiceRouter,
  type HostServiceRouter,
  registerHerdrDomain,
} from '../protocol-router/index.ts'
import type { RemoteHerdrProxy } from '../remote-hosts/herdr-proxy.ts'
import { dispatchHerdrHostContextHookRequest } from './adapters/agy/host-context-hook.ts'
import type { HerdrClient, HerdrClientOptions } from './client.ts'
import type { HerdrIpcSender } from './ipc-dispatch.ts'
import {
  createHerdrPauseState,
  createHerdrRuntime,
  type HerdrRuntime,
  type HerdrRuntimeExtras,
} from './runtime.ts'

export type HerdrIpcController = {
  readonly client: HerdrClient
  readonly runtime: HerdrRuntime
  readonly router: HostServiceRouter
  notifyWindowVisibility(anyVisible: boolean): void
  notifyWindowFocused(): void
  setExternalActive(active: boolean): void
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
  extras?: Pick<
    HerdrRuntimeExtras,
    | 'fetchVelaMessages'
    | 'fetchVelaSessionTitle'
    | 'listVelaCandidates'
    | 'listLocalVelaModels'
    | 'deleteLocalVelaSideSession'
    | 'forkLocalVelaSession'
    | 'velaAgentDir'
    | 'userDataDir'
    | 'renderMdxPreview'
  > & {
    onShowWindow?: () => BrowserWindow | undefined
    isNotificationsMuted?: () => boolean
    isNotificationsDisabled?: () => boolean
    getLocale?: () => SupportedLocale
    presentAlert?: DesktopAlertPresenter
    router?: HostServiceRouter
    remoteProxy?: RemoteHerdrProxy
  },
): HerdrIpcController {
  const remoteProxy = extras?.remoteProxy
  const getMainWindows = () => filterMainWindows(BrowserWindow.getAllWindows())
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
    for (const window of getMainWindows()) {
      window.webContents.send(HERDR_NAVIGATE_TERMINAL, address)
    }
  }

  const runtime: HerdrRuntime = createHerdrRuntime(options, {
    fetchVelaMessages: extras?.fetchVelaMessages,
    fetchVelaSessionTitle: extras?.fetchVelaSessionTitle,
    listVelaCandidates: extras?.listVelaCandidates,
    listLocalVelaModels: extras?.listLocalVelaModels,
    deleteLocalVelaSideSession: extras?.deleteLocalVelaSideSession,
    forkLocalVelaSession: extras?.forkLocalVelaSession,
    velaAgentDir: extras?.velaAgentDir,
    userDataDir: extras?.userDataDir,
    renderMdxPreview: extras?.renderMdxPreview,
    resizeAttachmentImage: (bytes, maxEdge) => {
      const image = nativeImage.createFromBuffer(bytes)
      if (image.isEmpty()) return undefined
      const { width, height } = image.getSize()
      if (width <= 0 || height <= 0) return undefined
      return image
        .resize(width >= height ? { width: maxEdge } : { height: maxEdge })
        .toDataURL()
    },
    notifications: {
      present: (payload, { onClick, onClose }) => {
        if (extras?.presentAlert) {
          return extras.presentAlert(
            {
              engine: payload.engine,
              title: payload.cardTitle,
              nativeTitle: payload.title,
              body: payload.body,
              subtitle: payload.subtitle,
              state: payload.state,
              stateLabel: payload.stateLabel,
              silent: payload.silent,
              dedupeKey: `herdr:${payload.address}`,
            },
            { onClick, onClose },
          )
        }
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
        getMainWindows().some((window) => window.isFocused()),
      isMuted: () => extras?.isNotificationsMuted?.() === true,
      isDisabled: () => extras?.isNotificationsDisabled?.() === true,
      getLocale: extras?.getLocale,
    },
  })

  const hookedSenders = new Set<number>()
  const snapshotSenders = new Map<
    number,
    ReturnType<typeof createSnapshotDeltaSender>
  >()
  let disposed = false

  const getWindowDeltaSender = (contents: WebContents) => {
    let sender = snapshotSenders.get(contents.id)
    if (!sender) {
      sender = createSnapshotDeltaSender((frame) => {
        if (contents.isDestroyed()) return false
        contents.send(HERDR_SNAPSHOT_DELTA, frame)
        return true
      })
      snapshotSenders.set(contents.id, sender)
    }
    return sender
  }

  const hookSender = (contents: WebContents) => {
    if (hookedSenders.has(contents.id)) return
    hookedSenders.add(contents.id)
    const id = contents.id
    const cleanup = () => {
      snapshotSenders.delete(id)
      remoteProxy?.closeSender(id)
      runtime.disconnectClient(id)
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
    if (disposed) return
    const overlaid = remoteProxy
      ? remoteProxy.overlaySnapshot(snapshot)
      : snapshot
    for (const window of getMainWindows()) {
      if (window.isVisible()) {
        hookSender(window.webContents)
        getWindowDeltaSender(window.webContents).push(overlaid)
      }
    }
  }

  const broadcastTranscript = (state: HerdrTranscriptState<Message>) => {
    if (disposed) return
    for (const window of getMainWindows()) {
      if (window.isVisible()) {
        window.webContents.send(HERDR_TRANSCRIPT_UPDATE, state)
      }
    }
  }

  const broadcastLivePreview = (preview: HerdrLivePreview) => {
    if (disposed) return
    for (const window of getMainWindows()) {
      if (window.isVisible()) {
        window.webContents.send(HERDR_LIVE_PREVIEW, preview)
      }
    }
  }

  const broadcastReplySuggestions = (state: HerdrReplySuggestionsState) => {
    if (disposed) return
    for (const window of getMainWindows()) {
      if (window.isVisible()) {
        window.webContents.send(HERDR_REPLY_SUGGESTIONS, state)
      }
    }
  }

  const broadcastStepSummary = (update: HerdrStepSummaryUpdate) => {
    if (disposed) return
    for (const window of getMainWindows()) {
      if (window.isVisible()) {
        window.webContents.send(HERDR_STEP_SUMMARY, update)
      }
    }
  }

  const unsubscribeSnapshot = runtime.subscribeSnapshot(broadcast)
  const unsubscribeTranscript = runtime.subscribeTranscript(broadcastTranscript)
  const unsubscribeLivePreview =
    runtime.subscribeLivePreview(broadcastLivePreview)
  const unsubscribeReplySuggestions = runtime.subscribeReplySuggestions(
    broadcastReplySuggestions,
  )
  const unsubscribeStepSummary =
    runtime.subscribeStepSummary(broadcastStepSummary)

  const unsubscribeRemoteOverlay = remoteProxy?.subscribeOverlayChanged(() => {
    broadcast(runtime.client.getSnapshot())
  })
  const unsubscribeRemoteTranscript =
    remoteProxy?.subscribeTranscript(broadcastTranscript)
  const unsubscribeRemoteLivePreview =
    remoteProxy?.subscribeLivePreview(broadcastLivePreview)
  const unsubscribeRemoteReplySuggestions =
    remoteProxy?.subscribeReplySuggestions(broadcastReplySuggestions)
  const unsubscribeRemoteStepSummary =
    remoteProxy?.subscribeStepSummary(broadcastStepSummary)

  const router = extras?.router ?? createHostServiceRouter()
  const herdrDomain = registerHerdrDomain(router, runtime)

  const requestHandler = registerContractIpcHandler({
    channel: HERDR_REQUEST,
    unauthorizedMessage: 'Rejected Herdr IPC request from unauthorized frame',
    onRequest: (sender, request) => {
      hookSender(sender)
      if (
        typeof request === 'object' &&
        request !== null &&
        (request as { method?: unknown }).method === 'getSnapshot'
      ) {
        snapshotSenders.get(sender.id)?.reset()
      }
      const wrapped = wrapSender(sender)
      const dispatchLocal = (req: unknown) =>
        router.dispatch('herdr', req, {
          caller: 'local-electron-only',
          sender: wrapped,
        })
      return remoteProxy
        ? remoteProxy.interceptHerdrRequest(wrapped, request, dispatchLocal)
        : dispatchLocal(request)
    },
  })

  const hostContextHookHandler = registerContractIpcHandler({
    channel: HERDR_HOST_CONTEXT_HOOK,
    unauthorizedMessage:
      'Rejected Herdr host-context hook request from unauthorized frame',
    onRequest: async (_sender, request) =>
      dispatchHerdrHostContextHookRequest(request, {
        home: options?.home,
        env: options?.env,
      }),
  })

  const onControl = (event: IpcMainEvent, payload: unknown) => {
    if (!isAuthorizedMainFrameSender(event.sender, event.senderFrame)) return
    try {
      if (remoteProxy?.handleAttachControl(event.sender.id, payload)) return
      runtime.handleAttachControl(event.sender.id, payload)
    } catch (error) {
      console.error('Ignored invalid Herdr attach control payload:', error)
    }
  }
  ipcMain.on(HERDR_ATTACH_CONTROL, onControl)

  const pauseState = createHerdrPauseState((nextPaused) => {
    if (disposed) return
    runtime.setPaused(nextPaused)
  })

  return {
    client: runtime.client,
    runtime,
    router,
    notifyWindowVisibility(anyVisible: boolean) {
      if (disposed) return
      pauseState.setWindowsVisible(anyVisible)
    },
    notifyWindowFocused() {
      if (disposed) return
      runtime.notifyWindowFocused()
    },
    setExternalActive(active: boolean) {
      if (disposed) return
      pauseState.setExternalActive(active)
    },
    dispose() {
      if (disposed) return
      disposed = true
      hookedSenders.clear()
      snapshotSenders.clear()
      unsubscribeSnapshot()
      unsubscribeTranscript()
      unsubscribeLivePreview()
      unsubscribeReplySuggestions()
      unsubscribeStepSummary()
      unsubscribeRemoteOverlay?.()
      unsubscribeRemoteTranscript?.()
      unsubscribeRemoteLivePreview?.()
      unsubscribeRemoteReplySuggestions?.()
      unsubscribeRemoteStepSummary?.()
      requestHandler.dispose()
      herdrDomain.dispose()
      hostContextHookHandler.dispose()
      ipcMain.removeListener(HERDR_ATTACH_CONTROL, onControl)
      runtime.dispose()
    },
  }
}
