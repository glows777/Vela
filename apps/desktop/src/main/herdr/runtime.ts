/**
 * Electron-free Herdr runtime orchestrator shared by Desktop IPC,
 * `HostServiceRouter`, and headless Mobile Bridge. Encapsulates client
 * lifecycle, per-client transcript watch refcounting, active-terminal presence,
 * snapshot/event fan-out, and pause/resume without importing `electron`.
 */

import type { StreamDeltaEvent } from '@glows777/vela'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrLivePreview,
  HerdrReplySuggestionsState,
  HerdrSettings,
  HerdrSnapshot,
  HerdrStepSummaryUpdate,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import type { HerdrContractRequest } from '../../shared/protocol/herdr-contract.ts'
import type { HerdrArchiveService } from './archive-service.ts'
import { isCheckpointTurnEdge } from './checkpoints.ts'
import { HerdrClient, type HerdrClientOptions } from './client.ts'
import { HerdrClientPresence } from './client-presence.ts'
import type { HerdrSnapshotDeltaUpdate } from './client-snapshot.ts'
import type { HerdrDisconnectedService } from './disconnected-service.ts'
import {
  dispatchHerdrRequest,
  dispatchValidatedHerdrRequest,
  HerdrAttachRegistry,
  type HerdrIpcSender,
} from './ipc-dispatch.ts'
import { SeenTracker } from './labels.ts'
import type { HerdrOngoingService } from './ongoing-service.ts'
import type { HerdrPermissionService } from './permission-service.ts'
import type { HerdrProjectTerminalReplacer } from './project-relaunch.ts'
import type { HerdrQueueService } from './queue-service.ts'
import { invalidateRemoteMachineLook } from './remote-look.ts'
import type { HerdrRewindService } from './rewind.ts'
import {
  createHerdrRuntimeServices,
  type HerdrRuntimeExtras,
} from './runtime-services.ts'
import type { HerdrScheduledSendService } from './scheduled-send.ts'
import type { HerdrSleepService } from './sleep-service.ts'
import type { HerdrSnoozeService } from './snooze-service.ts'
import type { HerdrActiveSubagentsService } from './subagent-active-service.ts'
import type { ManagedTerminalLifecycle } from './terminal-lifecycle/index.ts'
import type { HerdrTranscriptSearchService } from './transcript-search.ts'
import type { HerdrTranscriptService } from './transcript-service.ts'
import type { HerdrTransportRetryService } from './transport-retry.ts'
import type { GitWorktreeService } from './worktree-service.ts'

export type { HerdrRuntimeExtras }

export type HerdrRuntime = {
  readonly client: HerdrClient
  readonly clientPresence: HerdrClientPresence
  readonly seenTracker: SeenTracker<HerdrTerminal>
  readonly registry: HerdrAttachRegistry
  readonly transcriptService: HerdrTranscriptService
  readonly queueService: HerdrQueueService
  readonly rewindService: HerdrRewindService
  readonly terminalLifecycle: ManagedTerminalLifecycle
  readonly sleepService: HerdrSleepService
  readonly snoozeService: HerdrSnoozeService
  readonly ongoingService: HerdrOngoingService
  readonly activeSubagentsService: HerdrActiveSubagentsService
  readonly disconnectedService: HerdrDisconnectedService
  readonly transportRetryService: HerdrTransportRetryService
  readonly scheduledSendService: HerdrScheduledSendService
  readonly archiveService: HerdrArchiveService
  readonly transcriptSearchService: HerdrTranscriptSearchService
  readonly permissionService: HerdrPermissionService
  readonly worktreeService: GitWorktreeService
  handleRequest(sender: HerdrIpcSender, request: unknown): Promise<unknown>
  handleValidatedRequest(
    sender: HerdrIpcSender,
    request: HerdrContractRequest,
  ): Promise<unknown>
  handleAttachControl(senderId: number, payload: unknown): void
  disconnectClient(senderId: number): void
  subscribeSnapshot(listener: (snapshot: HerdrSnapshot) => void): () => void
  subscribeSnapshotDelta(
    listener: (update: HerdrSnapshotDeltaUpdate) => void,
  ): () => void
  subscribeTranscript(
    listener: (state: HerdrTranscriptState<Message>) => void,
  ): () => void
  subscribeLivePreview(
    listener: (preview: HerdrLivePreview) => void,
  ): () => void
  subscribeReplySuggestions(
    listener: (state: HerdrReplySuggestionsState) => void,
  ): () => void
  subscribeStepSummary(
    listener: (update: HerdrStepSummaryUpdate) => void,
  ): () => void
  setPaused(paused: boolean): void
  notifyWindowFocused(): void
  notifyVelaSessionChanged(sessionId: string): void
  notifyVelaStreamDelta(delta: StreamDeltaEvent): void
  getSettings(): HerdrSettings
  saveSettings(patch: Partial<HerdrSettings>): HerdrSettings
  setProjectTerminalReplacer(
    replacer: HerdrProjectTerminalReplacer | null,
  ): void
  dispose(): void
}

export type HerdrPauseState = {
  setWindowsVisible(visible: boolean): void
  setExternalActive(active: boolean): void
  isPaused(): boolean
}

/**
 * Tracks Desktop window visibility and external consumers (such as the embedded
 * Mobile Bridge) separately so closing windows to the macOS menu bar never
 * pauses `HerdrRuntime` while an external bridge is running.
 */
export function createHerdrPauseState(
  setPaused: (paused: boolean) => void,
): HerdrPauseState {
  let windowsVisible = true
  let externalActive = false
  let paused = false

  const sync = () => {
    const nextPaused = !(windowsVisible || externalActive)
    paused = nextPaused
    setPaused(nextPaused)
  }

  return {
    setWindowsVisible(visible: boolean) {
      windowsVisible = visible
      sync()
    },
    setExternalActive(active: boolean) {
      externalActive = active
      sync()
    },
    isPaused: () => paused,
  }
}

export function createHerdrRuntime(
  options?: HerdrClientOptions,
  extras?: HerdrRuntimeExtras,
): HerdrRuntime {
  const client = new HerdrClient(options)
  const seenTracker = new SeenTracker<HerdrTerminal>((terminal, labels) =>
    client.label(terminal, labels),
  )
  const registry = new HerdrAttachRegistry()
  const presence = new HerdrClientPresence()
  const snapshotListeners = new Set<(snapshot: HerdrSnapshot) => void>()
  const snapshotDeltaListeners = new Set<
    (update: HerdrSnapshotDeltaUpdate) => void
  >()
  const transcriptListeners = new Set<
    (state: HerdrTranscriptState<Message>) => void
  >()
  const livePreviewListeners = new Set<(preview: HerdrLivePreview) => void>()

  let knownAddresses = new Set<string>()
  let paused = false
  let disposed = false

  let services!: ReturnType<typeof createHerdrRuntimeServices>

  const unwatchAddress = (address: string) =>
    services.transcriptService.unwatch(address)

  const unwatchTranscript = (clientId: number, address: string): void => {
    presence.unwatchTranscript(clientId, address, unwatchAddress)
  }

  const watchTranscript = (
    clientId: number,
    address: string,
  ): Promise<HerdrTranscriptState<Message>> => {
    if (disposed) {
      return services.transcriptService.getTranscript(address, false)
    }
    return presence.watchTranscript(
      clientId,
      address,
      async () => {
        const state = await services.transcriptService.getTranscript(
          address,
          true,
        )
        services.rememberTranscriptMeta(state)
        return state
      },
      unwatchAddress,
    )
  }

  services = createHerdrRuntimeServices({
    client,
    registry,
    presence,
    options,
    extras,
    watchTranscript,
    unwatchTranscript,
  })

  const {
    sessionTitleService,
    transcriptService,
    intelligenceService,
    sideChatService,
    queueService,
    rewindService,
    checkpointStore,
    terminalLifecycle,
    sleepService,
    snoozeService,
    ongoingService,
    activeSubagentsService,
    agyStatusArbitrator,
    disconnectedService,
    transportRetryService,
    scheduledSendService,
    archiveService,
    transcriptSearchService,
    permissionService,
    worktreeService,
    notificationController,
    dispatchExtras,
  } = services

  const disconnectClient = (senderId: number): void => {
    registry.closeSender(senderId)
    transcriptSearchService.cancelClient(senderId)
    if (presence.disconnectClient(senderId, unwatchAddress)) {
      services.syncNotificationActiveTerminals()
    }
  }

  const emitSnapshot = (snapshot: HerdrSnapshot) => {
    if (disposed || paused) return
    for (const listener of snapshotListeners) listener(snapshot)
  }

  const emitSnapshotDelta = (update: HerdrSnapshotDeltaUpdate) => {
    if (disposed || paused) return
    for (const listener of snapshotDeltaListeners) listener(update)
  }

  const emitTranscript = (state: HerdrTranscriptState<Message>) => {
    services.rememberTranscriptMeta(state)
    if (disposed || paused) return
    const enriched = intelligenceService.enrichTranscript(state)
    for (const listener of transcriptListeners) listener(enriched)
  }

  const emitLivePreview = (preview: HerdrLivePreview) => {
    if (disposed || paused) return
    for (const listener of livePreviewListeners) listener(preview)
  }

  const unsubscribeTranscript = transcriptService.onUpdate(emitTranscript)
  const unsubscribeLivePreview =
    transcriptService.onLivePreview(emitLivePreview)

  let lastConnection = client.getSnapshot().connection
  const lastStatusByAddress = new Map<string, string>()
  if (lastConnection === 'connected') {
    void sideChatService.sweepStale('remote').catch(() => {})
  }
  const unsubscribeClientRemoved = client.onTerminalRemoved((address) => {
    registry.evictParked(address)
    transcriptService.markTerminalClosed(address)
    queueService.forgetTerminal(address)
    sleepService.forgetTerminal(address)
    snoozeService.forgetTerminal(address)
    ongoingService.forgetTerminal(address)
    activeSubagentsService.forgetTerminal(address)
    agyStatusArbitrator.forgetTerminal(address)
    disconnectedService.forgetTerminal(address)
    transportRetryService.cancel(address)
    intelligenceService.replySuggestionService.cancelTerminal(address)
  })
  const unsubscribeClientDelta = client.subscribeDelta(emitSnapshotDelta)
  const unsubscribeClient = client.subscribe((snapshot) => {
    const prevConnection = lastConnection
    lastConnection = snapshot.connection
    if (snapshot.connection !== 'connected') {
      registry.clearParked()
    }
    if (snapshot.connection === 'connected' && prevConnection !== 'connected') {
      void sideChatService.sweepStale('remote').catch(() => {})
    }
    const nextAddresses = new Set<string>()
    for (const terminal of snapshot.terminals) {
      nextAddresses.add(terminal.address)
      if (terminal.state !== 'live') {
        registry.evictParked(terminal.address)
      }
      seenTracker.observe(terminal)
      if (terminal.state === 'live') {
        const nextStatus = terminal.status?.state ?? ''
        const prevStatus = lastStatusByAddress.get(terminal.address)
        lastStatusByAddress.set(terminal.address, nextStatus)
        const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
        const eligible =
          terminal.machine === null ||
          snapshot.machines.some(
            (m) => m.name === terminal.machine && m.state === 'connected',
          )
        if (
          cwd &&
          eligible &&
          prevStatus !== undefined &&
          isCheckpointTurnEdge(prevStatus, nextStatus)
        ) {
          void checkpointStore
            .snapshot(cwd, { machine: terminal.machine })
            .catch(() => {})
        }
      }
    }
    for (const address of knownAddresses) {
      if (!nextAddresses.has(address)) {
        registry.evictParked(address)
        seenTracker.forget(address)
        services.forgetTranscriptMeta(address)
        lastStatusByAddress.delete(address)
      }
    }
    if (snapshot.connection === 'connected') {
      const activeChanged = presence.pruneMissing(
        nextAddresses,
        (addr) => transcriptService.hasPendingMissGrace(addr),
        unwatchAddress,
      )
      if (activeChanged) services.syncNotificationActiveTerminals()
    }
    knownAddresses = nextAddresses
    intelligenceService.observeSnapshot(snapshot)
    sleepService.observeSnapshot(snapshot)
    snoozeService.observeSnapshot(snapshot)
    ongoingService.observeSnapshot(snapshot)
    activeSubagentsService.observeSnapshot(snapshot)
    agyStatusArbitrator.observeSnapshot(snapshot)
    disconnectedService.observeSnapshot(snapshot)
    transportRetryService.observeSnapshot(snapshot)
    sessionTitleService.observeSnapshot(snapshot)
    notificationController?.observeSnapshot(snapshot)
    emitSnapshot(snapshot)
    queueService.observeSnapshot(snapshot)
    scheduledSendService.observeSnapshot(snapshot)
    archiveService.observeSnapshot(snapshot)
  })

  client.start()

  return {
    client,
    clientPresence: presence,
    seenTracker,
    registry,
    transcriptService,
    queueService,
    rewindService,
    terminalLifecycle,
    sleepService,
    snoozeService,
    ongoingService,
    activeSubagentsService,
    disconnectedService,
    transportRetryService,
    scheduledSendService,
    archiveService,
    transcriptSearchService,
    permissionService,
    worktreeService,
    handleRequest(sender: HerdrIpcSender, request: unknown): Promise<unknown> {
      if (disposed) {
        return Promise.reject(new Error('Herdr runtime is disposed'))
      }
      return dispatchHerdrRequest(
        client,
        seenTracker,
        registry,
        sender,
        request,
        transcriptService,
        dispatchExtras,
      )
    },
    handleValidatedRequest(
      sender: HerdrIpcSender,
      request: HerdrContractRequest,
    ): Promise<unknown> {
      if (disposed) {
        return Promise.reject(new Error('Herdr runtime is disposed'))
      }
      return dispatchValidatedHerdrRequest(
        client,
        seenTracker,
        registry,
        sender,
        request,
        transcriptService,
        dispatchExtras,
      )
    },
    handleAttachControl(senderId: number, payload: unknown): void {
      if (disposed) return
      registry.control(senderId, payload)
    },
    disconnectClient,
    subscribeSnapshot(listener: (snapshot: HerdrSnapshot) => void): () => void {
      if (disposed) return () => {}
      snapshotListeners.add(listener)
      return () => {
        snapshotListeners.delete(listener)
      }
    },
    subscribeSnapshotDelta(
      listener: (update: HerdrSnapshotDeltaUpdate) => void,
    ): () => void {
      if (disposed) return () => {}
      snapshotDeltaListeners.add(listener)
      return () => {
        snapshotDeltaListeners.delete(listener)
      }
    },
    subscribeTranscript(
      listener: (state: HerdrTranscriptState<Message>) => void,
    ): () => void {
      if (disposed) return () => {}
      transcriptListeners.add(listener)
      return () => {
        transcriptListeners.delete(listener)
      }
    },
    subscribeLivePreview(
      listener: (preview: HerdrLivePreview) => void,
    ): () => void {
      if (disposed) return () => {}
      livePreviewListeners.add(listener)
      return () => {
        livePreviewListeners.delete(listener)
      }
    },
    subscribeReplySuggestions: (listener) =>
      disposed
        ? () => {}
        : intelligenceService.subscribeReplySuggestions(listener),
    subscribeStepSummary: (listener) =>
      disposed ? () => {} : intelligenceService.subscribeStepSummary(listener),
    setPaused(nextPaused: boolean): void {
      if (disposed) return
      if (nextPaused) {
        paused = true
        queueService.setPaused(true)
        sleepService.setPaused(true)
        ongoingService.setPaused(true)
        activeSubagentsService.setPaused(true)
        agyStatusArbitrator.setPaused(true)
        transcriptService.setPaused(true)
        sessionTitleService.setPaused(true)
        archiveService.setPaused(true)
        presence.clearActive()
        services.syncNotificationActiveTerminals()
        return
      }
      const wasPaused = paused
      paused = false
      if (wasPaused) {
        queueService.setPaused(false)
        sleepService.setPaused(false)
        ongoingService.setPaused(false)
        activeSubagentsService.setPaused(false)
        agyStatusArbitrator.setPaused(false)
        transcriptService.setPaused(false)
        sessionTitleService.setPaused(false)
        archiveService.setPaused(false)
      }
      const snap = client.getSnapshot()
      if (
        wasPaused &&
        snap.connection !== 'connected' &&
        snap.connection !== 'disabled'
      ) {
        client.reconnect()
      }
      emitSnapshot(snap)
    },
    notifyWindowFocused(): void {
      if (disposed) return
      notificationController?.notifyWindowFocused()
    },
    notifyVelaSessionChanged(sessionId: string): void {
      if (disposed) return
      transcriptService.notifyVelaSessionChanged(sessionId)
    },
    notifyVelaStreamDelta(delta: StreamDeltaEvent): void {
      if (disposed) return
      transcriptService.notifyVelaStreamDelta(delta)
    },
    getSettings: services.getSettings,
    saveSettings: services.saveSettings,
    setProjectTerminalReplacer: services.setProjectTerminalReplacer,
    dispose(): void {
      if (disposed) return
      disposed = true
      unsubscribeClient()
      unsubscribeClientDelta()
      unsubscribeClientRemoved()
      unsubscribeTranscript()
      unsubscribeLivePreview()
      snapshotListeners.clear()
      snapshotDeltaListeners.clear()
      transcriptListeners.clear()
      livePreviewListeners.clear()
      presence.clearAll()
      services.dispose()
      invalidateRemoteMachineLook(client)
      registry.closeAll()
      client.stop()
    },
  }
}
