import { ipcRenderer } from 'electron'
import type { Message } from '../shared/bridge.ts'
import {
  HERDR_ATTACH_CONTROL,
  HERDR_ATTACH_EVENT,
  HERDR_HOST_CONTEXT_HOOK,
  HERDR_LIVE_PREVIEW,
  HERDR_NAVIGATE_TERMINAL,
  HERDR_REQUEST,
  HERDR_SNAPSHOT,
  HERDR_SNAPSHOT_DELTA,
  HERDR_TRANSCRIPT_UPDATE,
  type HerdrAttachControl,
  type HerdrAttachEvent,
  type HerdrAttachInfo,
  type HerdrBridge,
  type HerdrLivePreview,
  type HerdrRequest,
  type HerdrSnapshot,
  type HerdrTranscriptState,
} from '../shared/herdr.ts'
import {
  applyHerdrSnapshotDelta,
  type HerdrSnapshotDeltaFrame,
} from '../shared/herdr-snapshot-delta.ts'
import { createContractInvoker } from './contract-proxy.ts'

const ask = createContractInvoker<HerdrRequest>(HERDR_REQUEST)

const sendControl = (control: HerdrAttachControl) => {
  ipcRenderer.send(HERDR_ATTACH_CONTROL, control)
}

type StreamSlot = {
  listener: (event: HerdrAttachEvent) => void
  ready: boolean
  queued: HerdrAttachEvent[]
}

export function createHerdrBridge(): HerdrBridge<Message> {
  const streams = new Map<string, StreamSlot>()
  let nextStreamId = 1
  let lastSnapshot: HerdrSnapshot | null = null
  let lastSnapshotSeq = 0
  let resyncing = false
  const snapshotListeners = new Set<(snapshot: HerdrSnapshot) => void>()

  const notifySnapshotListeners = (snapshot: HerdrSnapshot) => {
    lastSnapshot = snapshot
    for (const listener of snapshotListeners) listener(snapshot)
  }

  const onFullSnapshot = (
    _event: Electron.IpcRendererEvent,
    snapshot: HerdrSnapshot,
  ) => {
    notifySnapshotListeners(snapshot)
  }

  const onDeltaSnapshot = (
    _event: Electron.IpcRendererEvent,
    frame: HerdrSnapshotDeltaFrame,
  ) => {
    if (frame.kind === 'full' && frame.snapshot) {
      lastSnapshotSeq = frame.seq
      notifySnapshotListeners(frame.snapshot)
      return
    }
    if (
      frame.kind === 'delta' &&
      frame.delta &&
      lastSnapshot !== null &&
      (lastSnapshotSeq === 0 || frame.seq === lastSnapshotSeq + 1)
    ) {
      const next = applyHerdrSnapshotDelta(lastSnapshot, frame.delta)
      if (next) {
        lastSnapshotSeq = frame.seq
        notifySnapshotListeners(next)
        return
      }
    }
    // Missing base or sequence gap: resync full snapshot once cleanly.
    if (!resyncing) {
      resyncing = true
      void ask<HerdrSnapshot>({ method: 'getSnapshot' })
        .then((full) => {
          lastSnapshotSeq = 0
          notifySnapshotListeners(full)
        })
        .catch(() => {})
        .finally(() => {
          resyncing = false
        })
    }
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
    getSnapshot: async () => {
      const snapshot = await ask<HerdrSnapshot>({ method: 'getSnapshot' })
      lastSnapshot = snapshot
      lastSnapshotSeq = 0
      return snapshot
    },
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
        }
      }
    },
    reconnect: () => ask({ method: 'reconnect' }),
    run: (input) => ask({ method: 'run', input }),
    launchAgent: (intent) => ask({ method: 'launchAgent', intent }),
    resumeTerminal: (terminal) => ask({ method: 'resumeTerminal', terminal }),
    sleepTerminal: (terminal) => ask({ method: 'sleepTerminal', terminal }),
    wakeTerminal: (terminal) => ask({ method: 'wakeTerminal', terminal }),
    get: (terminal) => ask({ method: 'get', terminal }),
    kill: (terminal) => ask({ method: 'kill', terminal }),
    rm: (terminal) => ask({ method: 'rm', terminal }),
    label: (terminal, labels) => ask({ method: 'label', terminal, labels }),
    rename: (terminal, title) => ask({ method: 'rename', terminal, title }),
    markSeen: (terminal, again) => ask({ method: 'markSeen', terminal, again }),
    markUnread: (terminal) => ask({ method: 'markUnread', terminal }),
    setPinned: (terminal, pinned) =>
      ask({ method: 'setPinned', terminal, pinned }),
    send: (terminal, text, opts) =>
      ask({ method: 'send', terminal, text, opts }),
    keys: (terminal, keys) => ask({ method: 'keys', terminal, keys }),
    interrupt: (terminal, timeout) =>
      ask({ method: 'interrupt', terminal, timeout }),
    put: (terminal, name, dataBase64) =>
      ask({ method: 'put', terminal, name, dataBase64 }),
    readAttachmentImage: (terminal, path, options) =>
      ask({
        method: 'readAttachmentImage',
        terminal,
        path,
        ...(options?.thumbnail !== undefined
          ? { thumbnail: options.thumbnail }
          : {}),
      }),
    readAssistantImage: (terminal, path, options) =>
      ask({
        method: 'readAssistantImage',
        terminal,
        path,
        ...(options?.thumbnail !== undefined
          ? { thumbnail: options.thumbnail }
          : {}),
      }),
    readScreen: (terminal) => ask({ method: 'readScreen', terminal }),
    openInHerdr: (terminal) => ask({ method: 'openInHerdr', terminal }),
    renameSpace: (input) => ask({ method: 'renameSpace', input }),
    machineConnect: (machine) => ask({ method: 'machineConnect', machine }),
    machineAdd: (input) => ask({ method: 'machineAdd', input }),
    machineRename: (input) => ask({ method: 'machineRename', input }),
    machineRm: (machine) => ask({ method: 'machineRm', machine }),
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
    getTranscript: (terminal, watch) =>
      ask({ method: 'getTranscript', terminal, watch }),
    unwatchTranscript: (terminal) =>
      ask({ method: 'unwatchTranscript', terminal }),
    loadEarlierTranscript: (terminal) =>
      ask({ method: 'loadEarlierTranscript', terminal }),
    listTranscriptCandidates: (terminal) =>
      ask({ method: 'listTranscriptCandidates', terminal }),
    bindTranscript: (terminal, sessionId, path) =>
      ask({ method: 'bindTranscript', terminal, sessionId, path }),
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
    getApproval: (terminal, opts) =>
      ask({
        method: 'getApproval',
        terminal,
        ...(opts?.probeUnreported !== undefined
          ? { probeUnreported: opts.probeUnreported }
          : {}),
      }),
    resolveApproval: (input) => ask({ method: 'resolveApproval', input }),
    setActiveTerminal: (terminal) =>
      ask({ method: 'setActiveTerminal', terminal }),
    onNavigateTerminal(listener) {
      const wrapped = (_event: Electron.IpcRendererEvent, address: string) =>
        listener(address)
      ipcRenderer.on(HERDR_NAVIGATE_TERMINAL, wrapped)
      return () => {
        ipcRenderer.off(HERDR_NAVIGATE_TERMINAL, wrapped)
      }
    },
    getSettings: () => ask({ method: 'getSettings' }),
    saveSettings: (patch) => ask({ method: 'saveSettings', patch }),
    getHostContextHookStatus: () =>
      ipcRenderer.invoke(HERDR_HOST_CONTEXT_HOOK, { method: 'getStatus' }),
    manageHostContextHook: (action) =>
      ipcRenderer.invoke(HERDR_HOST_CONTEXT_HOOK, {
        method: 'manage',
        action,
      }),
    askSideChat: (input) => ask({ method: 'askSideChat', input }),
    cancelSideChat: (input) => ask({ method: 'cancelSideChat', input }),
    closeSideChat: (input) => ask({ method: 'closeSideChat', input }),
    getModelControl: (terminal, refresh) =>
      ask({ method: 'getModelControl', terminal, refresh }),
    applyModelChange: (input) => ask({ method: 'applyModelChange', input }),
    listCommands: (terminal) => ask({ method: 'listCommands', terminal }),
    enqueueMessage: (input) => ask({ method: 'enqueueMessage', input }),
    steerMessage: (input) => ask({ method: 'steerMessage', input }),
    sendQueuedNow: (input) => ask({ method: 'sendQueuedNow', input }),
    takeQueuedMessage: (input) => ask({ method: 'takeQueuedMessage', input }),
    removeQueuedMessage: (input) =>
      ask({ method: 'removeQueuedMessage', input }),
    clearQueue: (terminal) => ask({ method: 'clearQueue', terminal }),
    listRewindPoints: (terminal) =>
      ask({ method: 'listRewindPoints', terminal }),
    previewRewind: (terminal, messageId) =>
      ask({ method: 'previewRewind', terminal, messageId }),
    executeRewind: (input) => ask({ method: 'executeRewind', input }),
    rewindForResend: (input) => ask({ method: 'rewindForResend', input }),
    branchSession: (input) => ask({ method: 'branchSession', input }),
    setScheduledSend: (input) => ask({ method: 'setScheduledSend', input }),
    cancelScheduledSend: (terminal) =>
      ask({ method: 'cancelScheduledSend', terminal }),
    sendScheduledNow: (terminal) =>
      ask({ method: 'sendScheduledNow', terminal }),
    archiveTerminal: (terminal) => ask({ method: 'archiveTerminal', terminal }),
    listArchivedChats: () => ask({ method: 'listArchivedChats' }),
    getArchivedTranscript: (archiveId) =>
      ask({ method: 'getArchivedTranscript', archiveId }),
    loadEarlierArchivedTranscript: (archiveId) =>
      ask({ method: 'loadEarlierArchivedTranscript', archiveId }),
    reopenArchivedChat: (archiveId) =>
      ask({ method: 'reopenArchivedChat', archiveId }),
    forgetArchivedChat: (archiveId) =>
      ask({ method: 'forgetArchivedChat', archiveId }),
  }
}
