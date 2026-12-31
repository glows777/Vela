import { ipcRenderer } from 'electron'
import type { Message } from '../shared/bridge.ts'
import {
  HERDR_ATTACH_CONTROL,
  HERDR_ATTACH_EVENT,
  HERDR_HOST_CONTEXT_HOOK,
  HERDR_LIVE_PREVIEW,
  HERDR_NAVIGATE_TERMINAL,
  HERDR_REPLY_SUGGESTIONS,
  HERDR_REQUEST,
  HERDR_SNAPSHOT,
  HERDR_SNAPSHOT_DELTA,
  HERDR_STEP_SUMMARY,
  HERDR_TRANSCRIPT_UPDATE,
  type HerdrAttachControl,
  type HerdrAttachEvent,
  type HerdrAttachInfo,
  type HerdrBridge,
  type HerdrLivePreview,
  type HerdrReplySuggestionsState,
  type HerdrRequest,
  type HerdrSnapshot,
  type HerdrStepSummaryUpdate,
  type HerdrTranscriptState,
} from '../shared/herdr.ts'
import {
  createSnapshotDeltaReceiver,
  type HerdrSnapshotDeltaFrame,
} from '../shared/herdr-snapshot-delta.ts'
import { HERDR_PRELOAD_METHOD_SPECS } from '../shared/protocol/preload-specs.ts'
import { createContractMethodProxy } from './contract-proxy.ts'

const ask = <TResult = unknown>(request: HerdrRequest): Promise<TResult> =>
  ipcRenderer.invoke(HERDR_REQUEST, request) as Promise<TResult>

const sendControl = (control: HerdrAttachControl) => {
  ipcRenderer.send(HERDR_ATTACH_CONTROL, control)
}

function subscribeChannel<T>(
  channel: string,
  listener: (payload: T) => void,
): () => void {
  const wrapped = (_event: Electron.IpcRendererEvent, payload: T) =>
    listener(payload)
  ipcRenderer.on(channel, wrapped)
  return () => {
    ipcRenderer.off(channel, wrapped)
  }
}

type HerdrCustomBridgeKey =
  | 'getSnapshot'
  | 'onSnapshot'
  | 'attach'
  | 'onTranscriptUpdate'
  | 'onLivePreview'
  | 'onReplySuggestions'
  | 'onStepSummary'
  | 'onNavigateTerminal'
  | 'getHostContextHookStatus'
  | 'manageHostContextHook'

type HerdrProxiedBridge = Required<
  Omit<HerdrBridge<Message>, HerdrCustomBridgeKey>
>

type StreamSlot = {
  listener: (event: HerdrAttachEvent) => void
  ready: boolean
  queued: HerdrAttachEvent[]
}

export function createHerdrBridge(): HerdrBridge<Message> {
  const streams = new Map<string, StreamSlot>()
  let nextStreamId = 1
  const snapshotListeners = new Set<(snapshot: HerdrSnapshot) => void>()

  const snapshotReceiver = createSnapshotDeltaReceiver({
    fetchFull: () => ask<HerdrSnapshot>({ method: 'getSnapshot' }),
    onSnapshot: (snapshot) => {
      for (const listener of snapshotListeners) listener(snapshot)
    },
  })

  const onFullSnapshot = (
    _event: Electron.IpcRendererEvent,
    snapshot: HerdrSnapshot,
  ) => {
    snapshotReceiver.onLegacyFullSnapshot(snapshot)
  }

  const onDeltaSnapshot = (
    _event: Electron.IpcRendererEvent,
    frame: HerdrSnapshotDeltaFrame,
  ) => {
    snapshotReceiver.onFrame(frame)
  }

  const onAttachEvent = (
    _event: Electron.IpcRendererEvent,
    streamId: string,
    payload: HerdrAttachEvent,
  ) => {
    const slot = streams.get(streamId)
    if (!slot) return
    if (!slot.ready) {
      slot.queued.push(payload)
      return
    }
    if (payload.type === 'closed') removeStream(streamId)
    slot.listener(payload)
  }

  const addStream = (streamId: string, slot: StreamSlot) => {
    if (streams.size === 0) ipcRenderer.on(HERDR_ATTACH_EVENT, onAttachEvent)
    streams.set(streamId, slot)
  }

  const removeStream = (streamId: string) => {
    if (!streams.delete(streamId)) return
    if (streams.size === 0) ipcRenderer.off(HERDR_ATTACH_EVENT, onAttachEvent)
  }

  return {
    ...createContractMethodProxy<HerdrProxiedBridge, HerdrRequest>(
      ask,
      HERDR_PRELOAD_METHOD_SPECS,
    ),
    getSnapshot: () => snapshotReceiver.getSnapshot(),
    onSnapshot(listener) {
      if (snapshotListeners.size === 0) {
        ipcRenderer.on(HERDR_SNAPSHOT, onFullSnapshot)
        ipcRenderer.on(HERDR_SNAPSHOT_DELTA, onDeltaSnapshot)
      }
      snapshotListeners.add(listener)
      return () => {
        snapshotListeners.delete(listener)
        if (snapshotListeners.size === 0) {
          ipcRenderer.off(HERDR_SNAPSHOT, onFullSnapshot)
          ipcRenderer.off(HERDR_SNAPSHOT_DELTA, onDeltaSnapshot)
          snapshotReceiver.reset()
        }
      }
    },
    attach(opts, onEvent) {
      const streamId = `hs-${nextStreamId++}`
      const slot: StreamSlot = { listener: onEvent, ready: false, queued: [] }
      addStream(streamId, slot)
      return new Promise((resolve, reject) => {
        ask<HerdrAttachInfo>({ method: 'attach', streamId, opts }).then(
          (info) => {
            resolve({
              terminal: info.terminal,
              automaticInput: info.automaticInput,
              resizeNotifications: info.resizeNotifications,
              write: (data, automatic) =>
                sendControl({ type: 'write', streamId, data, automatic }),
              resize: (cols, rows) =>
                sendControl({ type: 'resize', streamId, cols, rows }),
              focus: (focused) =>
                sendControl({ type: 'focus', streamId, focused }),
              ack: (bytes) => sendControl({ type: 'ack', streamId, bytes }),
              close: () => {
                removeStream(streamId)
                return ask({ method: 'detach', streamId })
              },
            })
            queueMicrotask(() => {
              if (streams.get(streamId) !== slot) return
              slot.ready = true
              while (slot.queued.length > 0 && streams.get(streamId) === slot) {
                const next = slot.queued.shift()!
                if (next.type === 'closed') removeStream(streamId)
                slot.listener(next)
              }
            })
          },
          (error) => {
            removeStream(streamId)
            reject(error)
          },
        )
      })
    },
    onTranscriptUpdate: (listener) =>
      subscribeChannel<HerdrTranscriptState<Message>>(
        HERDR_TRANSCRIPT_UPDATE,
        listener,
      ),
    onLivePreview: (listener) =>
      subscribeChannel<HerdrLivePreview>(HERDR_LIVE_PREVIEW, listener),
    onReplySuggestions: (listener) =>
      subscribeChannel<HerdrReplySuggestionsState>(
        HERDR_REPLY_SUGGESTIONS,
        listener,
      ),
    onStepSummary: (listener) =>
      subscribeChannel<HerdrStepSummaryUpdate>(HERDR_STEP_SUMMARY, listener),
    onNavigateTerminal: (listener) =>
      subscribeChannel<string>(HERDR_NAVIGATE_TERMINAL, listener),
    getHostContextHookStatus: () =>
      ipcRenderer.invoke(HERDR_HOST_CONTEXT_HOOK, { method: 'getStatus' }),
    manageHostContextHook: (action) =>
      ipcRenderer.invoke(HERDR_HOST_CONTEXT_HOOK, {
        method: 'manage',
        action,
      }),
  }
}
