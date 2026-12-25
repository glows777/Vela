/**
 * Electron-free Herdr runtime orchestrator shared by Desktop IPC and headless bridges.
 * Encapsulates all Herdr services, per-client transcript watch refcounting, per-client
 * active-terminal tracking, and lifecycle fan-out without importing `electron`.
 */

import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { StreamDeltaEvent } from '@glows777/vela'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrLivePreview,
  HerdrModelChoice,
  HerdrRunInput,
  HerdrSettings,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { DEFAULT_AUTO_SLEEP_MINUTES } from '../../shared/herdr-ops.ts'
import type { MdxPreviewRenderer } from '../../shared/intelligent-ui/mdx-preview.ts'
import { extractLatestAssistantPreviewAsync } from '../notification-hud-model.ts'
import { isGenericApprovalTitle } from './approval-parser.ts'
import { getHerdrApproval } from './approval-service.ts'
import { readPendingApprovalToolCalls } from './approval-subagent-calls.ts'
import { HerdrArchiveService } from './archive-service.ts'
import { createHerdrAssistantImageReader } from './assistant-images.ts'
import { createHerdrAttachmentImageReader } from './attachment-images.ts'
import type { LocalVelaCandidatesLister } from './binding.ts'
import {
  createHerdrBranchService,
  type LocalVelaSessionForker,
} from './branch.ts'
import { HerdrCheckpointStore, isCheckpointTurnEdge } from './checkpoints.ts'
import { HerdrClient, type HerdrClientOptions } from './client.ts'
import type { HerdrSnapshotDeltaUpdate } from './client-snapshot.ts'
import { deliverTerminalPrompt } from './commands.ts'
import {
  dispatchHerdrRequest,
  HerdrAttachRegistry,
  type HerdrDispatchExtras,
  type HerdrIpcSender,
} from './ipc-dispatch.ts'
import { SeenTracker } from './labels.ts'
import { launchHerdrTerminal } from './launch.ts'
import { HerdrModelControlService } from './model-service.ts'
import {
  HerdrNotificationController,
  type HerdrNotificationControllerOptions,
} from './notifications.ts'
import { loadHerdrSettings, saveHerdrSettings } from './preferences.ts'
import { runWithPtyReclamation } from './pty-headroom.ts'
import { HerdrQueueService } from './queue-service.ts'
import { invalidateRemoteMachineLook } from './remote-look.ts'
import { HerdrRewindService } from './rewind.ts'
import { HerdrScheduledSendService } from './scheduled-send.ts'
import {
  HerdrSessionTitleService,
  type VelaSessionTitleFetcher,
} from './session-titles.ts'
import { HerdrSideChatService } from './side-chat.ts'
import { formatVelaTranscriptSummary } from './side-chat-vela.ts'
import { HerdrSlashCommandService } from './slash-commands.ts'
import {
  HerdrSleepService,
  type HerdrSleepServiceOptions,
} from './sleep-service.ts'
import {
  HerdrTranscriptService,
  type HerdrTranscriptServiceOptions,
  type VelaMessagesFetcher,
} from './transcript-service.ts'
import {
  extractLatestAssistantErrorCandidate,
  HerdrTransportRetryService,
  type TransportRetryDeps,
} from './transport-retry.ts'

type HerdrRuntimeNotificationOptions = Omit<
  HerdrNotificationControllerOptions,
  'getSettings' | 'isDedupEnabled'
>

type HerdrRuntimeTranscriptOptions = Omit<
  HerdrTranscriptServiceOptions,
  | 'client'
  | 'fetchVelaMessages'
  | 'listLocalVelaCandidates'
  | 'onBindingResolved'
  | 'getSessionTitle'
>

export type HerdrRuntimeExtras = {
  fetchVelaMessages?: VelaMessagesFetcher
  fetchVelaSessionTitle?: VelaSessionTitleFetcher
  listVelaCandidates?: LocalVelaCandidatesLister
  listLocalVelaModels?: () => Promise<HerdrModelChoice[]>
  deleteLocalVelaSideSession?: (
    id: string,
    parentSessionId: string,
  ) => Promise<boolean>
  forkLocalVelaSession?: LocalVelaSessionForker
  velaAgentDir?: string
  userDataDir?: string
  resizeAttachmentImage?: (bytes: Buffer, maxEdge: number) => string | undefined
  renderMdxPreview?: MdxPreviewRenderer
  notifications?: HerdrRuntimeNotificationOptions
  transcriptOptions?: HerdrRuntimeTranscriptOptions
  sleepOptions?: Partial<
    Pick<
      HerdrSleepServiceOptions,
      | 'sweepIntervalMs'
      | 'restIdleMs'
      | 'restRecheckMs'
      | 'restStaticWaitMs'
      | 'quitGraceMs'
      | 'wakeReadyTimeoutMs'
      | 'pollMs'
      | 'psRunner'
      | 'readPtyUsage'
      | 'killProcessGroup'
    >
  >
  retryOptions?: Partial<Pick<TransportRetryDeps, 'delaysMs' | 'retryPrompt'>>
}

export type HerdrRuntime = {
  readonly client: HerdrClient
  readonly seenTracker: SeenTracker<HerdrTerminal>
  readonly registry: HerdrAttachRegistry
  readonly transcriptService: HerdrTranscriptService
  readonly queueService: HerdrQueueService
  readonly sleepService: HerdrSleepService
  readonly transportRetryService: HerdrTransportRetryService
  readonly scheduledSendService: HerdrScheduledSendService
  readonly archiveService: HerdrArchiveService
  handleRequest(sender: HerdrIpcSender, request: unknown): Promise<unknown>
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
  setPaused(paused: boolean): void
  notifyVelaSessionChanged(sessionId: string): void
  notifyVelaStreamDelta(delta: StreamDeltaEvent): void
  getSettings(): HerdrSettings
  saveSettings(patch: Partial<HerdrSettings>): HerdrSettings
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
  const sessionTitleService = new HerdrSessionTitleService({
    client,
    fetchVelaSessionTitle: extras?.fetchVelaSessionTitle,
    homeDir: options?.home,
  })
  const transcriptService = new HerdrTranscriptService({
    ...extras?.transcriptOptions,
    client,
    fetchVelaMessages: extras?.fetchVelaMessages,
    listLocalVelaCandidates: extras?.listVelaCandidates,
    homeDir: extras?.transcriptOptions?.homeDir ?? options?.home,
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
  const queueService = new HerdrQueueService({
    client,
    notifySent: (address) => transcriptService.notifySent(address),
  })
  const checkpointBaseDir = extras?.userDataDir
    ? join(extras.userDataDir, 'herdr-checkpoints')
    : join(tmpdir(), 'vela-herdr-checkpoints')
  const rewindBackupDir = extras?.userDataDir
    ? join(extras.userDataDir, 'herdr-rewind-backups')
    : join(tmpdir(), 'vela-herdr-rewind-backups')
  const checkpointStore = new HerdrCheckpointStore({
    baseDir: checkpointBaseDir,
  })
  const launchOptions = {
    home: options?.home,
    env: options?.env,
  }
  const scheduledSendService = new HerdrScheduledSendService({
    client,
    userDataDir: extras?.userDataDir,
    notifySent: (address) => transcriptService.notifySent(address),
  })
  const attachmentImageReader = createHerdrAttachmentImageReader({
    client,
    home: options?.home,
    env: options?.env,
    resizeImage: extras?.resizeAttachmentImage,
  })
  const assistantImageReader = createHerdrAssistantImageReader({
    client,
    resolveActiveBinding: (address) =>
      transcriptService.resolveActiveBinding(address),
    home: options?.home,
    env: options?.env,
    resizeImage: extras?.resizeAttachmentImage,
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
  const getSettings = (): HerdrSettings => settings
  const saveSettings = (patch: Partial<HerdrSettings>): HerdrSettings => {
    settings = saveHerdrSettings(patch, extras?.userDataDir)
    return settings
  }
  const archiveService = new HerdrArchiveService({
    client,
    transcriptService,
    fetchVelaMessages: extras?.fetchVelaMessages,
    getSettings,
    launchOptions,
    userDataDir: extras?.userDataDir,
    homeDir: extras?.transcriptOptions?.homeDir ?? options?.home,
    agyDataDir: extras?.transcriptOptions?.agyDataDir,
    io: extras?.transcriptOptions?.io,
  })

  const rewindService = new HerdrRewindService({
    client,
    checkpoints: checkpointStore,
    transcriptService,
    fetchVelaMessages: extras?.fetchVelaMessages,
    forkLocalVelaSession: extras?.forkLocalVelaSession,
    getSettings,
    launchOptions,
    homeDir: options?.home,
    backupDir: rewindBackupDir,
    env: options?.env,
  })
  const branchService = createHerdrBranchService({
    client,
    transcriptService,
    fetchVelaMessages: extras?.fetchVelaMessages,
    forkLocalVelaSession: extras?.forkLocalVelaSession,
    getSettings,
    launchOptions,
    homeDir: options?.home,
  })

  const resolveNotificationPreview: NonNullable<
    HerdrNotificationControllerOptions['resolvePreview']
  > = async (terminal, alertState) => {
    if (alertState === 'done') {
      const state = await transcriptService.getTranscript(
        terminal.address,
        false,
        true,
      )
      return extractLatestAssistantPreviewAsync(
        state.messages,
        extras?.renderMdxPreview,
      )
    }
    if (alertState === 'blocked') {
      const approval = await getHerdrApproval(client, terminal.address, {
        readPendingCalls: (address) =>
          readPendingApprovalToolCalls(transcriptService, address),
      })
      if (!approval) return undefined
      const parsedTitle = approval.parsed.title.trim()
      if (parsedTitle && !isGenericApprovalTitle(parsedTitle))
        return parsedTitle
      return terminal.status?.msg?.trim() || parsedTitle || undefined
    }
    return undefined
  }

  const notificationController = extras?.notifications
    ? new HerdrNotificationController({
        resolvePreview: resolveNotificationPreview,
        ...extras.notifications,
        isDedupEnabled: () => settings.suppressWhenHerdrFrontmost,
        getSettings,
      })
    : undefined

  const watchedByClient = new Map<number, Map<string, number>>()
  const watchersByAddress = new Map<string, Set<number>>()
  const activeTerminalByClient = new Map<number, string>()
  const snapshotListeners = new Set<(snapshot: HerdrSnapshot) => void>()
  const snapshotDeltaListeners = new Set<
    (update: HerdrSnapshotDeltaUpdate) => void
  >()
  const transcriptListeners = new Set<
    (state: HerdrTranscriptState<Message>) => void
  >()
  const livePreviewListeners = new Set<(preview: HerdrLivePreview) => void>()

  const isViewedAddress = (address: string): boolean => {
    for (const active of activeTerminalByClient.values()) {
      if (active === address) return true
    }
    if (watchersByAddress.has(address)) return true
    return registry.hasActiveAttach(address)
  }

  let sleepService!: HerdrSleepService
  const withPtyReclamation = <T>(action: () => Promise<T>): Promise<T> =>
    runWithPtyReclamation(action, {
      reclaimForLaunch: (need, reason) =>
        sleepService.reclaimIdleSleepingPtys(need, reason),
      readUsage: extras?.sleepOptions?.readPtyUsage,
      locale: extras?.notifications?.getLocale,
    })
  const launchTerminalWithReclamation = (
    input: HerdrRunInput,
  ): Promise<HerdrTerminal> =>
    withPtyReclamation(() => launchHerdrTerminal(client, input, launchOptions))

  sleepService = new HerdrSleepService({
    client,
    launchTerminal: launchTerminalWithReclamation,
    resolveActiveBinding: (address) =>
      transcriptService.resolveActiveBinding(address),
    markTerminalClosed: (address) =>
      transcriptService.markTerminalClosed(address),
    isViewed: isViewedAddress,
    hasDraftOrTyping: (address) => registry.hasActiveAttach(address, true),
    hasQueuedMessages: (address) =>
      Boolean(queueService.getQueuesSnapshot()[address]?.items.length),
    getAutoSleepMinutes: () =>
      settings.autoSleepMinutes ?? DEFAULT_AUTO_SLEEP_MINUTES,
    stateDir: extras?.userDataDir,
    homeDir: options?.home,
    ...extras?.sleepOptions,
  })

  const transportRetryService = new HerdrTransportRetryService({
    getSnapshot: () => client.getSnapshot(),
    setTransportRetries: (next) => client.setTransportRetries(next),
    isEnabled: () => settings.autoRetryTransport !== false,
    readLatestAssistantText: async (address) => {
      const state = await transcriptService.getTranscript(address, false, true)
      return extractLatestAssistantErrorCandidate(state.messages)
    },
    deliverRetryPrompt: async (address, prompt) => {
      const target = await sleepService.ensureAwakeForSend(address)
      await deliverTerminalPrompt(client, target, prompt)
      transcriptService.notifySent(target)
    },
    ...extras?.retryOptions,
  })

  let knownAddresses = new Set<string>()
  let nextWatchToken = 0
  let paused = false
  let disposed = false

  const syncNotificationActiveTerminals = () => {
    notificationController?.setActiveTerminals(activeTerminalByClient.values())
  }

  const unwatchTranscript = (clientId: number, address: string): void => {
    const addresses = watchedByClient.get(clientId)
    if (!addresses?.delete(address)) return
    if (addresses.size === 0) watchedByClient.delete(clientId)

    const clients = watchersByAddress.get(address)
    if (!clients) return
    clients.delete(clientId)
    if (clients.size === 0) {
      watchersByAddress.delete(address)
      transcriptService.unwatch(address)
    }
  }

  const watchTranscript = async (
    clientId: number,
    address: string,
  ): Promise<HerdrTranscriptState<Message>> => {
    if (disposed) {
      return transcriptService.getTranscript(address, false)
    }
    let addresses = watchedByClient.get(clientId)
    if (!addresses) {
      addresses = new Map()
      watchedByClient.set(clientId, addresses)
    }
    const existingToken = addresses.get(address)
    const registrationToken =
      existingToken === undefined ? ++nextWatchToken : undefined
    if (registrationToken !== undefined) {
      addresses.set(address, registrationToken)
    }

    let clients = watchersByAddress.get(address)
    if (!clients) {
      clients = new Set()
      watchersByAddress.set(address, clients)
    }
    clients.add(clientId)

    try {
      return await transcriptService.getTranscript(address, true)
    } catch (error) {
      if (
        registrationToken !== undefined &&
        watchedByClient.get(clientId)?.get(address) === registrationToken
      ) {
        unwatchTranscript(clientId, address)
      }
      throw error
    }
  }

  const disconnectClient = (senderId: number): void => {
    registry.closeSender(senderId)
    if (activeTerminalByClient.delete(senderId)) {
      syncNotificationActiveTerminals()
    }
    const addresses = watchedByClient.get(senderId)
    if (!addresses) return
    watchedByClient.delete(senderId)
    for (const address of addresses.keys()) {
      const clients = watchersByAddress.get(address)
      if (!clients) continue
      clients.delete(senderId)
      if (clients.size === 0) {
        watchersByAddress.delete(address)
        transcriptService.unwatch(address)
      }
    }
  }

  const dispatchExtras: HerdrDispatchExtras = {
    setActiveTerminal: (address, senderId) => {
      if (address === null) {
        activeTerminalByClient.delete(senderId)
      } else {
        activeTerminalByClient.set(senderId, address)
      }
      syncNotificationActiveTerminals()
    },
    watchTranscript,
    unwatchTranscript,
    getSettings,
    saveSettings,
    sideChatService,
    modelControlService,
    slashCommandService,
    queueService,
    rewindService,
    branchService,
    scheduledSendService,
    archiveService,
    attachmentImageReader,
    assistantImageReader,
    launchOptions,
    sleepService,
    transportRetryService,
    launchTerminal: launchTerminalWithReclamation,
    withPtyReclamation,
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
    if (disposed || paused) return
    for (const listener of transcriptListeners) listener(state)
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
    transcriptService.markTerminalClosed(address)
  })
  const unsubscribeClientDelta = client.subscribeDelta(emitSnapshotDelta)
  const unsubscribeClient = client.subscribe((snapshot) => {
    const prevConnection = lastConnection
    lastConnection = snapshot.connection
    if (snapshot.connection === 'connected' && prevConnection !== 'connected') {
      void sideChatService.sweepStale('remote').catch(() => {})
    }
    const nextAddresses = new Set<string>()
    for (const terminal of snapshot.terminals) {
      nextAddresses.add(terminal.address)
      seenTracker.observe(terminal)
      if (terminal.machine === null && terminal.state === 'live') {
        const nextStatus = terminal.status?.state ?? ''
        const prevStatus = lastStatusByAddress.get(terminal.address)
        lastStatusByAddress.set(terminal.address, nextStatus)
        const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
        if (
          cwd &&
          prevStatus !== undefined &&
          isCheckpointTurnEdge(prevStatus, nextStatus)
        ) {
          void checkpointStore.snapshot(cwd).catch(() => {})
        }
      }
    }
    for (const address of knownAddresses) {
      if (!nextAddresses.has(address)) {
        seenTracker.forget(address)
        lastStatusByAddress.delete(address)
      }
    }
    if (snapshot.connection === 'connected') {
      for (const address of [...watchersByAddress.keys()]) {
        if (
          nextAddresses.has(address) ||
          transcriptService.hasPendingMissGrace(address)
        ) {
          continue
        }
        const clients = watchersByAddress.get(address)
        watchersByAddress.delete(address)
        if (clients) {
          for (const clientId of clients) {
            const addresses = watchedByClient.get(clientId)
            if (!addresses) continue
            addresses.delete(address)
            if (addresses.size === 0) watchedByClient.delete(clientId)
          }
        }
        transcriptService.unwatch(address)
      }
      let activeChanged = false
      for (const [clientId, activeAddress] of [...activeTerminalByClient]) {
        if (
          nextAddresses.has(activeAddress) ||
          transcriptService.hasPendingMissGrace(activeAddress)
        ) {
          continue
        }
        activeTerminalByClient.delete(clientId)
        activeChanged = true
      }
      if (activeChanged) syncNotificationActiveTerminals()
    }
    knownAddresses = nextAddresses
    sleepService.observeSnapshot(snapshot)
    transportRetryService.observeSnapshot(snapshot)
    sessionTitleService.observeSnapshot(snapshot)
    notificationController?.observeSnapshot(snapshot)
    emitSnapshot(snapshot)
    queueService.observeSnapshot(snapshot)
    scheduledSendService.observeSnapshot(snapshot)
  })

  client.start()

  return {
    client,
    seenTracker,
    registry,
    transcriptService,
    queueService,
    sleepService,
    transportRetryService,
    scheduledSendService,
    archiveService,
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
    setPaused(nextPaused: boolean): void {
      if (disposed) return
      if (nextPaused) {
        paused = true
        sleepService.setPaused(true)
        transcriptService.setPaused(true)
        sessionTitleService.setPaused(true)
        activeTerminalByClient.clear()
        syncNotificationActiveTerminals()
        return
      }
      const wasPaused = paused
      paused = false
      if (wasPaused) {
        sleepService.setPaused(false)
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
      emitSnapshot(snap)
    },
    notifyVelaSessionChanged(sessionId: string): void {
      if (disposed) return
      transcriptService.notifyVelaSessionChanged(sessionId)
    },
    notifyVelaStreamDelta(delta: StreamDeltaEvent): void {
      if (disposed) return
      transcriptService.notifyVelaStreamDelta(delta)
    },
    getSettings,
    saveSettings,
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
      watchedByClient.clear()
      watchersByAddress.clear()
      activeTerminalByClient.clear()
      sleepService.dispose()
      transportRetryService.dispose()
      notificationController?.dispose()
      modelControlService.dispose()
      slashCommandService.clear()
      queueService.dispose()
      scheduledSendService.dispose()
      archiveService.dispose()
      attachmentImageReader.clear()
      assistantImageReader.clear()
      sideChatService.dispose()
      sessionTitleService.dispose()
      transcriptService.dispose()
      invalidateRemoteMachineLook(client)
      registry.closeAll()
      client.stop()
    },
  }
}
