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
import {
  type ContractMethodSpec,
  createContractMethodProxy,
} from './contract-proxy.ts'

const ask = <TResult = unknown>(request: HerdrRequest): Promise<TResult> =>
  ipcRenderer.invoke(HERDR_REQUEST, request) as Promise<TResult>

const sendControl = (control: HerdrAttachControl) => {
  ipcRenderer.send(HERDR_ATTACH_CONTROL, control)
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

const imageOptionsBuilder = (
  terminal: unknown,
  path: unknown,
  options: unknown,
): Record<string, unknown> => {
  const thumb = (options as { thumbnail?: boolean } | undefined)?.thumbnail
  return {
    terminal,
    path,
    ...(thumb !== undefined ? { thumbnail: thumb } : {}),
  }
}

const HERDR_PROXY_METHODS: Readonly<
  Record<keyof HerdrProxiedBridge & HerdrRequest['method'], ContractMethodSpec>
> = {
  reconnect: [],
  run: ['input'],
  launchAgent: ['intent'],
  resumeTerminal: ['terminal'],
  sleepTerminal: ['terminal'],
  wakeTerminal: ['terminal'],
  reconnectDisconnected: ['terminal'],
  get: ['terminal'],
  kill: ['terminal'],
  rm: ['terminal'],
  restartTerminal: ['terminal'],
  label: ['terminal', 'labels'],
  rename: ['terminal', 'title'],
  markSeen: ['terminal', 'again'],
  markUnread: ['terminal'],
  setPinned: ['terminal', 'pinned'],
  send: ['terminal', 'text', 'opts'],
  keys: ['terminal', 'keys'],
  interrupt: ['terminal', 'timeout'],
  put: ['terminal', 'name', 'dataBase64'],
  readAttachmentImage: imageOptionsBuilder,
  readAssistantImage: imageOptionsBuilder,
  readScreen: (terminal, opts) => {
    const styled = (opts as { styled?: boolean } | undefined)?.styled
    return { terminal, ...(styled !== undefined ? { styled } : {}) }
  },
  openInHerdr: ['terminal'],
  renameSpace: ['input'],
  machineConnect: ['machine'],
  machineAdd: ['input'],
  machineRename: ['input'],
  machineRm: ['machine'],
  getTranscript: ['terminal', 'watch'],
  getSubagentTranscript: ['input'],
  unwatchTranscript: ['terminal'],
  loadEarlierTranscript: ['terminal'],
  listTranscriptCandidates: ['terminal'],
  bindTranscript: ['terminal', 'sessionId', 'path'],
  getApproval: (terminal, opts) => {
    const probe = (opts as { probeUnreported?: boolean } | undefined)
      ?.probeUnreported
    return {
      terminal,
      ...(probe !== undefined ? { probeUnreported: probe } : {}),
    }
  },
  resolveApproval: ['input'],
  setActiveTerminal: ['terminal'],
  setDraftTerminals: ['terminals'],
  getSettings: [],
  saveSettings: ['patch'],
  askSideChat: ['input'],
  cancelSideChat: ['input'],
  closeSideChat: ['input'],
  getModelControl: ['terminal', 'refresh'],
  applyModelChange: ['input'],
  listCommands: ['terminal'],
  getReplySuggestions: ['terminal'],
  getStepSummaries: ['terminal', 'keys'],
  enqueueMessage: ['input'],
  steerMessage: ['input'],
  sendQueuedNow: ['input'],
  takeQueuedMessage: ['input'],
  removeQueuedMessage: ['input'],
  clearQueue: ['terminal'],
  listRewindPoints: ['terminal'],
  previewRewind: ['terminal', 'messageId'],
  executeRewind: ['input'],
  rewindForResend: ['input'],
  branchSession: ['input'],
  setScheduledSend: ['input'],
  cancelScheduledSend: ['terminal'],
  sendScheduledNow: ['terminal'],
  snoozeTerminal: ['input'],
  resumeSnoozedNow: ['terminal'],
  cancelSnooze: ['terminal'],
  archiveTerminal: ['terminal'],
  listArchivedChats: [],
  getArchivedTranscript: ['archiveId'],
  loadEarlierArchivedTranscript: ['archiveId'],
  reopenArchivedChat: ['archiveId'],
  forgetArchivedChat: ['archiveId'],
  searchTranscripts: ['input'],
  getPermissionState: ['terminal'],
  setPermissionMode: ['input'],
  listWorktreeBranches: ['input'],
  inspectWorktree: ['input'],
  removeWorktree: ['input'],
  getWorktreePrStatus: ['input'],
  lookupWorktreePr: ['input'],
  checkoutPrWorktree: ['input'],
}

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
      HERDR_PROXY_METHODS,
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
    onTranscriptUpdate(listener) {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        state: HerdrTranscriptState<Message>,
      ) => listener(state)
      ipcRenderer.on(HERDR_TRANSCRIPT_UPDATE, wrapped)
      return () => {
        ipcRenderer.off(HERDR_TRANSCRIPT_UPDATE, wrapped)
      }
    },
    onLivePreview(listener) {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        preview: HerdrLivePreview,
      ) => listener(preview)
      ipcRenderer.on(HERDR_LIVE_PREVIEW, wrapped)
      return () => {
        ipcRenderer.off(HERDR_LIVE_PREVIEW, wrapped)
      }
    },
    onReplySuggestions(listener) {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        state: HerdrReplySuggestionsState,
      ) => listener(state)
      ipcRenderer.on(HERDR_REPLY_SUGGESTIONS, wrapped)
      return () => {
        ipcRenderer.off(HERDR_REPLY_SUGGESTIONS, wrapped)
      }
    },
    onStepSummary(listener) {
      const wrapped = (
        _event: Electron.IpcRendererEvent,
        update: HerdrStepSummaryUpdate,
      ) => listener(update)
      ipcRenderer.on(HERDR_STEP_SUMMARY, wrapped)
      return () => {
        ipcRenderer.off(HERDR_STEP_SUMMARY, wrapped)
      }
    },
    onNavigateTerminal(listener) {
      const wrapped = (_event: Electron.IpcRendererEvent, address: string) =>
        listener(address)
      ipcRenderer.on(HERDR_NAVIGATE_TERMINAL, wrapped)
      return () => {
        ipcRenderer.off(HERDR_NAVIGATE_TERMINAL, wrapped)
      }
    },
    getHostContextHookStatus: () =>
      ipcRenderer.invoke(HERDR_HOST_CONTEXT_HOOK, { method: 'getStatus' }),
    manageHostContextHook: (action) =>
      ipcRenderer.invoke(HERDR_HOST_CONTEXT_HOOK, {
        method: 'manage',
        action,
      }),
  }
}
