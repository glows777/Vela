/** Electron main-process wiring for `window.vela.herdr`. */

import {
  BrowserWindow,
  type IpcMainEvent,
  ipcMain,
  type WebContents,
} from 'electron'
import type { Message } from '../../shared/bridge.ts'
import {
  HERDR_ATTACH_CONTROL,
  HERDR_ATTACH_EVENT,
  HERDR_REQUEST,
  HERDR_SNAPSHOT,
  HERDR_TRANSCRIPT_UPDATE,
  type HerdrSnapshot,
  type HerdrTerminal,
  type HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { HerdrClient, type HerdrClientOptions } from './client.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from './ipc-dispatch.ts'
import { SeenTracker } from './labels.ts'
import {
  HerdrTranscriptService,
  type VelaMessagesFetcher,
} from './transcript-service.ts'

export type HerdrIpcController = {
  readonly client: HerdrClient
  notifyWindowVisibility(anyVisible: boolean): void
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
  extras?: { fetchVelaMessages?: VelaMessagesFetcher },
): HerdrIpcController {
  const client = new HerdrClient(options)
  const seenTracker = new SeenTracker<HerdrTerminal>((terminal, labels) =>
    client.label(terminal, labels),
  )
  const registry = new HerdrAttachRegistry()
  const transcriptService = new HerdrTranscriptService({
    client,
    fetchVelaMessages: extras?.fetchVelaMessages,
  })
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

  const unsubscribeTranscript = transcriptService.onUpdate(broadcastTranscript)

  const unsubscribe = client.subscribe((snapshot) => {
    const nextAddresses = new Set<string>()
    for (const terminal of snapshot.terminals) {
      nextAddresses.add(terminal.address)
      seenTracker.observe(terminal)
    }
    for (const address of knownAddresses) {
      if (!nextAddresses.has(address)) seenTracker.forget(address)
    }
    knownAddresses = nextAddresses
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
        return
      }
      const wasPaused = paused
      paused = false
      if (wasPaused) transcriptService.setPaused(false)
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
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribe()
      unsubscribeTranscript()
      transcriptService.dispose()
      registry.closeAll()
      ipcMain.removeHandler(HERDR_REQUEST)
      ipcMain.removeListener(HERDR_ATTACH_CONTROL, onControl)
      client.stop()
    },
  }
}
