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
import { HerdrClientPresence } from './client-presence.ts'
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
import { HerdrPermissionService } from './permission-service.ts'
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
import { HerdrTranscriptSearchService } from './transcript-search.ts'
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
import { GitWorktreeService } from './worktree-service.ts'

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
  readonly transcriptSearchService: HerdrTranscriptSearchService
  readonly permissionService: HerdrPermissionService
  readonly worktreeService: GitWorktreeService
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
  notifyWindowFocused(): void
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
  const worktreeService = new GitWorktreeService({
    machineExec: (execOpts) => client.machineExec(execOpts),
    home: options?.home,
    env: options?.env,
    userDataDir: extras?.userDataDir,
  })
  const launchOptions = {
    home: options?.home,
    env: options?.env,
    worktreeService,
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
  const transcriptMetaCache = new Map<
    string,
    { permissionMode?: string; messageCount: number }
  >()
  const rememberTranscriptMeta = (
    state: HerdrTranscriptState<Message>,
  ): void => {
    transcriptMetaCache.set(state.terminal, {
      ...(state.permissionMode ? { permissionMode: state.permissionMode } : {}),
      messageCount: state.messages.length,
    })
  }
  const transcriptSearchService = new HerdrTranscriptSearchService({
    client,
    resolveActiveBinding: (address) =>
      transcriptService.resolveActiveBinding(address),
    getCachedBinding: (address) => transcriptService.getCachedBinding(address),
    getTranscript: (address, watch) =>
      transcriptService.getTranscript(address, watch),
    homeDir: extras?.transcriptOptions?.homeDir ?? options?.home,
    agyDataDir: extras?.transcriptOptions?.agyDataDir,
    io: extras?.transcriptOptions?.io,
  })
  const permissionService = new HerdrPermissionService({
    client,
    resolveActiveBinding: (address) =>
      transcriptService.resolveActiveBinding(address),
    getCachedTranscriptMeta: (address) =>
      transcriptMetaCache.get(address) ?? null,
    getSettings,
    launchOptions: {
      home: options?.home,
      env: options?.env,
    },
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

  const presence = new HerdrClientPresence()
  const snapshotListeners = new Set<(snapshot: HerdrSnapshot) => void>()
  const snapshotDeltaListeners = new Set<
    (update: HerdrSnapshotDeltaUpdate) => void
  >()
  const transcriptListeners = new Set<
    (state: HerdrTranscriptState<Message>) => void
  >()
  const livePreviewListeners = new Set<(preview: HerdrLivePreview) => void>()

  const syncNotificationActiveTerminals = () => {
    notificationController?.setActiveTerminals(presence.activeTerminals())
  }

  const isViewedAddress = (address: string): boolean =>
    presence.isViewed(address, (a) => registry.hasActiveAttach(a))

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
    hasDraftOrTyping: (address) =>
      registry.hasActiveAttach(address, true) || presence.hasGuiDraft(address),
    hasQueuedMessages: (address) =>
      Boolean(queueService.getQueuesSnapshot()[address]?.items.length),
    getAutoSleepMinutes: () =>
      settings.autoSleepMinutes ?? DEFAULT_AUTO_SLEEP_MINUTES,
    getInjectHostContext: () => settings.injectHostContext,
    onRelaunched: (oldAddress, newAddress) => {
      const res = presence.handleRelaunched(oldAddress, newAddress)
      if (res.activeChanged) syncNotificationActiveTerminals()
      if (res.wasViewed) {
        extras?.notifications?.onNavigateTerminal?.(newAddress)
      }
    },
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
  let paused = false
  let disposed = false

  const unwatchAddress = (address: string) => transcriptService.unwatch(address)

  const unwatchTranscript = (clientId: number, address: string): void => {
    presence.unwatchTranscript(clientId, address, unwatchAddress)
  }

  const watchTranscript = (
    clientId: number,
    address: string,
  ): Promise<HerdrTranscriptState<Message>> => {
    if (disposed) {
      return transcriptService.getTranscript(address, false)
    }
    return presence.watchTranscript(
      clientId,
      address,
      async () => {
        const state = await transcriptService.getTranscript(address, true)
        rememberTranscriptMeta(state)
        return state
      },
      unwatchAddress,
    )
  }

  const disconnectClient = (senderId: number): void => {
    registry.closeSender(senderId)
    transcriptSearchService.cancelClient(senderId)
    if (presence.disconnectClient(senderId, unwatchAddress)) {
      syncNotificationActiveTerminals()
    }
  }

  const dispatchExtras: HerdrDispatchExtras = {
    setActiveTerminal: (address, senderId) => {
      presence.setActiveTerminal(senderId, address)
      syncNotificationActiveTerminals()
    },
    setDraftTerminals: (terminals, senderId) => {
      presence.setDraftTerminals(senderId, terminals)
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
    transcriptSearchService,
    permissionService,
    worktreeService,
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
    rememberTranscriptMeta(state)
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
    sleepService.forgetTerminal(address)
    transportRetryService.cancel(address)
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
        transcriptMetaCache.delete(address)
        lastStatusByAddress.delete(address)
      }
    }
    if (snapshot.connection === 'connected') {
      const activeChanged = presence.pruneMissing(
        nextAddresses,
        (addr) => transcriptService.hasPendingMissGrace(addr),
        unwatchAddress,
      )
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
        presence.clearActive()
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
      presence.clearAll()
      sleepService.dispose()
      transportRetryService.dispose()
      notificationController?.dispose()
      modelControlService.dispose()
      slashCommandService.clear()
      queueService.dispose()
      scheduledSendService.dispose()
      archiveService.dispose()
      transcriptSearchService.dispose()
      permissionService.dispose()
      worktreeService.dispose()
      transcriptMetaCache.clear()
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
