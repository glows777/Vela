/**
 * Subdomain service assembly for `HerdrRuntime` (transcript, model, queue,
 * rewind/branch, sleep/retry, notifications, archive, search, permissions,
 * and worktree services). Kept strictly free of `electron` imports.
 */

import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrModelChoice,
  HerdrRunInput,
  HerdrSettings,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import type { MdxPreviewRenderer } from '../../shared/intelligent-ui/mdx-preview.ts'
import { HerdrArchiveService } from './archive-service.ts'
import { createHerdrAssistantImageReader } from './assistant-images.ts'
import type { HerdrAttachRegistry } from './attach-registry.ts'
import { createHerdrAttachmentImageReader } from './attachment-images.ts'
import type { LocalVelaCandidatesLister } from './binding.ts'
import type { LocalVelaSessionForker } from './branch.ts'
import type { HerdrAgyStatusArbitrator } from './chat-busy.ts'
import { HerdrCheckpointStore, isCheckpointTurnEdge } from './checkpoints.ts'
import type { HerdrClient, HerdrClientOptions } from './client.ts'
import type { HerdrClientPresence } from './client-presence.ts'
import type { HerdrDisconnectedService } from './disconnected-service.ts'
import type { HerdrDispatchExtras } from './dispatch-types.ts'
import type { ImageResizer } from './image-cache.ts'
import {
  createHerdrIntelligenceServices,
  type HerdrIntelligenceService,
} from './intelligence-wiring.ts'
import type { SeenTracker } from './labels.ts'
import { launchHerdrTerminal } from './launch.ts'
import { HerdrModelControlService } from './model-service.ts'
import type {
  HerdrNotificationController,
  HerdrNotificationControllerOptions,
} from './notifications.ts'
import type { HerdrOngoingService } from './ongoing-service.ts'
import type { HerdrPermissionService } from './permission-service.ts'
import { loadHerdrSettings, saveHerdrSettings } from './preferences.ts'
import type { HerdrProjectTerminalReplacer } from './project-relaunch.ts'
import { runWithPtyReclamation } from './pty-headroom.ts'
import { HerdrQueueService } from './queue-service.ts'
import type { HerdrRewindService } from './rewind.ts'
import { HerdrScheduledSendService } from './scheduled-send.ts'
import {
  HerdrSessionTitleService,
  type VelaSessionTitleFetcher,
} from './session-titles.ts'
import { HerdrSideChatService } from './side-chat.ts'
import { formatVelaTranscriptSummary } from './side-chat-vela.ts'
import { HerdrSlashCommandService } from './slash-commands.ts'
import type {
  HerdrSleepService,
  HerdrSleepServiceOptions,
} from './sleep-service.ts'
import type { HerdrSnoozeService } from './snooze-service.ts'
import {
  createHerdrLifecycleServices,
  createHerdrNotificationController,
} from './snooze-wiring.ts'
import type { HerdrActiveSubagentsService } from './subagent-active-service.ts'
import { HerdrSubagentTranscriptService } from './subagent-transcript.ts'
import {
  createManagedTerminalLifecycle,
  type ManagedTerminalLifecycle,
} from './terminal-lifecycle/index.ts'
import { HerdrTranscriptSearchService } from './transcript-search.ts'
import {
  HerdrTranscriptService,
  type HerdrTranscriptServiceOptions,
  type VelaMessagesFetcher,
} from './transcript-service.ts'
import { createClientIO } from './transcript-watch.ts'
import {
  extractLatestAssistantErrorCandidate,
  type HerdrTransportRetryService,
  type TransportRetryDeps,
} from './transport-retry.ts'
import { GitWorktreeService } from './worktree-service.ts'
import type { ManagedTrustPolicy } from './worktree-trust.ts'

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
  resizeAttachmentImage?: ImageResizer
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

export type HerdrRuntimeServices = {
  readonly sessionTitleService: HerdrSessionTitleService
  readonly transcriptService: HerdrTranscriptService
  readonly intelligenceService: HerdrIntelligenceService
  readonly sideChatService: HerdrSideChatService
  readonly queueService: HerdrQueueService
  readonly rewindService: HerdrRewindService
  readonly terminalLifecycle: ManagedTerminalLifecycle
  readonly sleepService: HerdrSleepService
  readonly snoozeService: HerdrSnoozeService
  readonly ongoingService: HerdrOngoingService
  readonly activeSubagentsService: HerdrActiveSubagentsService
  readonly agyStatusArbitrator: HerdrAgyStatusArbitrator
  readonly disconnectedService: HerdrDisconnectedService
  readonly transportRetryService: HerdrTransportRetryService
  readonly scheduledSendService: HerdrScheduledSendService
  readonly archiveService: HerdrArchiveService
  readonly transcriptSearchService: HerdrTranscriptSearchService
  readonly permissionService: HerdrPermissionService
  readonly worktreeService: GitWorktreeService
  readonly notificationController?: HerdrNotificationController
  readonly dispatchExtras: HerdrDispatchExtras
  setProjectTerminalReplacer(
    replacer: HerdrProjectTerminalReplacer | null,
  ): void
  getSettings(): HerdrSettings
  saveSettings(patch: Partial<HerdrSettings>): HerdrSettings
  rememberTranscriptMeta(state: HerdrTranscriptState<Message>): void
  syncNotificationActiveTerminals(): void
  dispose(): void
}

export function createHerdrRuntimeServices(params: {
  client: HerdrClient
  seenTracker: SeenTracker<HerdrTerminal>
  registry: HerdrAttachRegistry
  presence: HerdrClientPresence
  options?: HerdrClientOptions
  extras?: HerdrRuntimeExtras
  watchTranscript: (
    clientId: number,
    address: string,
  ) => Promise<HerdrTranscriptState<Message>>
  unwatchTranscript: (clientId: number, address: string) => void
  unwatchAddress: (address: string) => void
}): HerdrRuntimeServices {
  const {
    client,
    seenTracker,
    registry,
    presence,
    options,
    extras,
    watchTranscript,
    unwatchTranscript,
    unwatchAddress,
  } = params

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

  let sleepService!: HerdrSleepService
  let notificationController: HerdrNotificationController | undefined
  const syncNotificationActiveTerminals = () => {
    notificationController?.setActiveTerminals(presence.activeTerminals())
  }
  const withPtyReclamation = <T>(action: () => Promise<T>): Promise<T> =>
    runWithPtyReclamation(action, {
      reclaimForLaunch: (need, reason) =>
        sleepService.reclaimIdleSleepingPtys(need, reason),
      readUsage: extras?.sleepOptions?.readPtyUsage,
      locale: extras?.notifications?.getLocale,
    })
  const launchTerminalWithReclamation = (
    input: HerdrRunInput,
    extra?: { managedTrustPolicy?: ManagedTrustPolicy },
  ): Promise<HerdrTerminal> =>
    withPtyReclamation(() =>
      launchHerdrTerminal(client, input, {
        ...launchOptions,
        ...(extra?.managedTrustPolicy
          ? { managedTrustPolicy: extra.managedTrustPolicy }
          : {}),
      }),
    )
  const handleRelaunched = (oldAddress: string, newAddress: string) => {
    const res = presence.handleRelaunched(oldAddress, newAddress)
    if (res.activeChanged) syncNotificationActiveTerminals()
    if (res.wasViewed) extras?.notifications?.onNavigateTerminal?.(newAddress)
  }

  const terminalLifecycle = createManagedTerminalLifecycle({
    client,
    launchTerminal: launchTerminalWithReclamation,
    onRelaunched: handleRelaunched,
  })

  const sessionTitleService = new HerdrSessionTitleService({
    client,
    lifecycle: terminalLifecycle,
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
  const resolveActiveBinding = (address: string) =>
    transcriptService.resolveActiveBinding(address)
  const notifySent = (address: string) => transcriptService.notifySent(address)
  const readLatestAssistantText = async (address: string) => {
    const state = await transcriptService.getTranscript(address, false, true)
    return extractLatestAssistantErrorCandidate(state.messages)
  }
  const sideChatService = new HerdrSideChatService({
    client,
    resolveActiveBinding,
    velaAgentDir: extras?.velaAgentDir,
    deleteLocalVelaSideSession: extras?.deleteLocalVelaSideSession,
    readTranscriptSummary: async (address) => {
      const state = await transcriptService.getTranscript(address, false, false)
      return formatVelaTranscriptSummary(state.messages)
    },
    userDataDir: extras?.userDataDir,
  })
  const intelligenceService = createHerdrIntelligenceServices({
    client,
    transcriptService,
    agentDir: extras?.velaAgentDir,
    userDataDir: extras?.userDataDir,
  })
  const slashCommandService = new HerdrSlashCommandService({
    homeDir: options?.home,
  })
  const queueService = new HerdrQueueService({
    client,
    lifecycle: terminalLifecycle,
    bindings: transcriptService,
    notifySent,
    homeDir: extras?.transcriptOptions?.homeDir ?? options?.home,
    env: options?.env,
  })
  const checkpointBaseDir = extras?.userDataDir
    ? join(extras.userDataDir, 'herdr-checkpoints')
    : join(tmpdir(), 'vela-herdr-checkpoints')
  const checkpointStore = new HerdrCheckpointStore({
    baseDir: checkpointBaseDir,
    machineExec: (execOpts) => client.machineExec(execOpts),
  })
  const withPromptSend = <T>(
    addr: string,
    wire: string,
    fn: () => Promise<T>,
  ) => queueService.withPromptSend(addr, wire, fn)
  const scheduledSendService = new HerdrScheduledSendService({
    client,
    lifecycle: terminalLifecycle,
    userDataDir: extras?.userDataDir,
    notifySent,
    withPromptSend,
  })
  const attachmentImageReader = createHerdrAttachmentImageReader({
    client,
    home: options?.home,
    env: options?.env,
    resizeImage: extras?.resizeAttachmentImage,
  })
  const assistantImageReader = createHerdrAssistantImageReader({
    client,
    resolveActiveBinding,
    home: options?.home,
    env: options?.env,
    resizeImage: extras?.resizeAttachmentImage,
  })
  const modelControlService = new HerdrModelControlService({
    client,
    catalogOptions: { listLocalVelaModels: extras?.listLocalVelaModels },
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
    velaAgentDir: extras?.velaAgentDir,
    env: options?.env,
    io: extras?.transcriptOptions?.io,
  })
  const transcriptHomeDir =
    extras?.transcriptOptions?.homeDir ?? options?.home ?? homedir()
  const agyDataDir =
    extras?.transcriptOptions?.agyDataDir ??
    process.env.ANTIGRAVITY_APP_DATA_DIR
  const sharedTranscriptIo =
    extras?.transcriptOptions?.io ??
    createClientIO(client, transcriptHomeDir, agyDataDir)
  const subagentTranscriptService = new HerdrSubagentTranscriptService({
    io: sharedTranscriptIo,
    resolveLiveTarget: async (address) => {
      const resolved = await resolveActiveBinding(address)
      if (!resolved) return null
      return {
        engine: resolved.binding.engine,
        binding: resolved.binding,
        machine: resolved.terminal.machine,
        cwd: resolved.terminal.foreground?.cwd || resolved.terminal.cwd,
        isArchived: false,
      }
    },
    resolveArchivedTarget: (archiveId) =>
      archiveService.resolveArchivedSubagentTarget(archiveId),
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
    resolveActiveBinding,
    getCachedBinding: (address) => transcriptService.getCachedBinding(address),
    getTranscript: (address, watch) =>
      transcriptService.getTranscript(address, watch),
    homeDir: extras?.transcriptOptions?.homeDir ?? options?.home,
    agyDataDir: extras?.transcriptOptions?.agyDataDir,
    io: extras?.transcriptOptions?.io,
  })

  const lifecycleServices = createHerdrLifecycleServices({
    client,
    terminalLifecycle,
    registry,
    presence,
    transcriptService,
    queueService,
    checkpointStore,
    getCachedTranscriptMeta: (address) =>
      transcriptMetaCache.get(address) ?? null,
    fetchVelaMessages: extras?.fetchVelaMessages,
    forkLocalVelaSession: extras?.forkLocalVelaSession,
    resolveActiveBinding,
    notifySent,
    readLatestAssistantText,
    getSettings,
    launchOptions,
    withPtyReclamation,
    launchTerminalWithReclamation,
    handleRelaunched,
    sleepOptions: extras?.sleepOptions,
    retryOptions: extras?.retryOptions,
    userDataDir: extras?.userDataDir,
    homeDir: options?.home,
    transcriptHomeDir: extras?.transcriptOptions?.homeDir,
    agyDataDir,
    env: options?.env,
    velaAgentDir: extras?.velaAgentDir,
  })
  sleepService = lifecycleServices.sleepService
  const {
    ongoingService,
    activeSubagentsService,
    agyStatusArbitrator,
    snoozeService,
    disconnectedService,
    permissionService,
    rewindService,
    branchService,
    transportRetryService,
  } = lifecycleServices

  notificationController = createHerdrNotificationController({
    client,
    terminalLifecycle,
    transcriptService,
    renderMdxPreview: extras?.renderMdxPreview,
    notifications: extras?.notifications,
    getSettings,
    snoozeService,
    activeSubagentsService,
    agyStatusArbitrator,
  })

  // Single authoritative atomic teardown across all Herdr sidecars.
  terminalLifecycle.registerTeardownHandler((address, opts) => {
    registry.evictParked(address)
    seenTracker.forget(address)
    transcriptMetaCache.delete(address)
    transcriptService.markTerminalClosed(address)
    queueService.forgetTerminal(address)
    snoozeService.forgetTerminal(address)
    ongoingService.forgetTerminal(address)
    activeSubagentsService.forgetTerminal(address)
    agyStatusArbitrator.forgetTerminal(address)
    disconnectedService.forgetTerminal(address)
    if (opts.cancelRetry) transportRetryService.forgetTerminal(address)
    scheduledSendService.forgetTerminal(address)
    sessionTitleService.forgetTerminal(address)
    intelligenceService.forgetTerminal(address)
    notificationController?.forgetTerminal(address)
  })

  // Single authoritative atomic migration on relaunch (oldAddress -> newAddress).
  terminalLifecycle.registerMigrationHandler((oldAddress, newAddress) => {
    sleepService.onTerminalMigrated(oldAddress, newAddress)
    snoozeService.migrateTerminal(oldAddress, newAddress)
    disconnectedService.onTerminalMigrated(oldAddress, newAddress)
    queueService.forgetTerminal(oldAddress)
    ongoingService.forgetTerminal(oldAddress)
    activeSubagentsService.forgetTerminal(oldAddress)
    agyStatusArbitrator.forgetTerminal(oldAddress)
    transportRetryService.forgetTerminal(oldAddress)
    sessionTitleService.forgetTerminal(oldAddress)
    intelligenceService.forgetTerminal(oldAddress)
    notificationController?.dismissTerminal(oldAddress)
    transcriptMetaCache.delete(oldAddress)
    seenTracker.forget(oldAddress)
    registry.evictParked(oldAddress)
    transcriptService.markTerminalClosed(oldAddress)
  })

  // Stage 1 ('state'): core runtime invariants + domain facet producers.
  terminalLifecycle.subscribe((event) => {
    if (event.type === 'connection_changed') {
      if (event.connection !== 'connected') {
        registry.clearParked()
      } else if (event.previousConnection !== 'connected') {
        void sideChatService.sweepStale('remote').catch(() => {})
      }
      return
    }
    if (event.type === 'phase_changed' && event.phase === 'exited') {
      registry.evictParked(event.address)
    }
    if (event.type === 'terminal_removed') {
      registry.evictParked(event.address)
      seenTracker.forget(event.address)
      transcriptMetaCache.delete(event.address)
    }
    if (
      event.type === 'status_changed' &&
      event.current.raw?.state === 'live' &&
      event.snapshot !== null &&
      isCheckpointTurnEdge(event.previousRawStatus ?? '', event.rawStatus ?? '')
    ) {
      const terminal = event.current.raw
      const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
      const eligible =
        terminal.machine === null ||
        event.snapshot.machines.some(
          (m) => m.name === terminal.machine && m.state === 'connected',
        )
      if (cwd && eligible) {
        void checkpointStore
          .snapshot(cwd, { machine: terminal.machine })
          .catch(() => {})
      }
    }
    intelligenceService.observeLifecycleEvent(event)
    if (event.type === 'snapshot_reconciled') {
      const snapshot = event.snapshot
      const nextAddresses = new Set<string>()
      for (const terminal of snapshot.terminals) {
        nextAddresses.add(terminal.address)
        if (terminal.state !== 'live') registry.evictParked(terminal.address)
        seenTracker.observe(terminal)
      }
      if (snapshot.connection === 'connected') {
        const activeChanged = presence.pruneMissing(
          nextAddresses,
          (addr) => transcriptService.hasPendingMissGrace(addr),
          unwatchAddress,
        )
        if (activeChanged) syncNotificationActiveTerminals()
      }
      sleepService.observeSnapshot(snapshot)
      snoozeService.observeSnapshot(snapshot)
      ongoingService.observeSnapshot(snapshot)
      activeSubagentsService.observeSnapshot(snapshot)
      agyStatusArbitrator.observeSnapshot(snapshot)
      disconnectedService.observeSnapshot(snapshot)
      transportRetryService.observeSnapshot(snapshot)
      sessionTitleService.observeSnapshot(snapshot)
    }
  }, 'state')

  // Stage 2 ('notify'): notification controller reads settled snooze/subagent state.
  if (notificationController) {
    const controller = notificationController
    terminalLifecycle.subscribe(
      (event) => controller.observeLifecycleEvent(event),
      'notify',
    )
  }

  // Stage 4 ('dispatch'): post-broadcast actuators (queue auto-drain, scheduled send, archive).
  terminalLifecycle.subscribe((event) => {
    if (event.type !== 'snapshot_reconciled') return
    queueService.observeSnapshot(event.snapshot)
    scheduledSendService.observeSnapshot(event.snapshot)
    archiveService.observeSnapshot(event.snapshot)
  }, 'dispatch')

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
    intelligenceService,
    modelControlService,
    slashCommandService,
    queueService,
    rewindService,
    branchService,
    scheduledSendService,
    archiveService,
    subagentTranscriptService,
    transcriptSearchService,
    permissionService,
    worktreeService,
    attachmentImageReader,
    assistantImageReader,
    launchOptions,
    sleepService,
    snoozeService,
    disconnectedService,
    transportRetryService,
    launchTerminal: launchTerminalWithReclamation,
    withPtyReclamation,
    terminalLifecycle,
    replaceProjectTerminal: terminalLifecycle.asProjectTerminalReplacer(),
    onTerminalRelaunched: handleRelaunched,
  }

  return {
    sessionTitleService,
    transcriptService,
    intelligenceService,
    sideChatService,
    queueService,
    rewindService,
    terminalLifecycle,
    sleepService,
    ongoingService,
    activeSubagentsService,
    agyStatusArbitrator,
    disconnectedService,
    transportRetryService,
    scheduledSendService,
    snoozeService,
    archiveService,
    transcriptSearchService,
    permissionService,
    worktreeService,
    notificationController,
    dispatchExtras,
    setProjectTerminalReplacer(replacer) {
      terminalLifecycle.setLegacyProjectReplacer(replacer)
    },
    getSettings,
    saveSettings,
    rememberTranscriptMeta,
    syncNotificationActiveTerminals,
    dispose() {
      terminalLifecycle.dispose()
      sleepService.dispose()
      snoozeService.dispose()
      ongoingService.dispose()
      activeSubagentsService.dispose()
      agyStatusArbitrator.dispose()
      disconnectedService.dispose()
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
      intelligenceService.dispose()
      sessionTitleService.dispose()
      transcriptService.dispose()
    },
  }
}
